/// <reference path="./lib/fresh.d.ts" />

// Cadence — hear the rhythm of your prose.
//
//   "This sentence has five words. Here are five more words. Five-word
//    sentences are fine. But several together become monotonous."
//                                                     — Gary Provost
//
// Cadence colours every sentence by its length, writes a small "score"
// under each paragraph (a sparkline of its sentence lengths), flags
// drones — runs of sentences that all have the same length — and opens a
// Rhythm Sheet: the whole piece drawn as one bar per sentence.
//
// It only measures. It never suggests, rewrites or generates a word: what
// you do with the music is up to you.

const editor = getEditor();

// ─── Sentence model ─────────────────────────────────────────────────────────

type Bucket = 0 | 1 | 2 | 3 | 4;

interface Sentence {
  start: number; // byte offset in the buffer
  end: number; // byte offset (exclusive)
  words: number;
  bucket: Bucket;
  drone: boolean; // part of a monotonous run
  preview: string; // first words, for the sheet
}

interface Paragraph {
  start: number; // byte offset of the paragraph's first char
  lastLineStart: number; // byte offset of the paragraph's last line
  end: number; // byte offset after the paragraph's last char
  line: number; // 0-based line of the first line
  sentences: Sentence[];
}

interface Analysis {
  paragraphs: Paragraph[];
  sentences: Sentence[];
  words: number;
  drones: number; // number of drone runs
}

// Buckets by word count — same thresholds the Rhythm Sheet legend shows.
const LIMITS = [4, 9, 17, 29]; // <=4 staccato, <=9 short, <=17 medium, <=29 long, else sweeping
const FG: [number, number, number][] = [
  [236, 200, 92], // staccato  — gold
  [126, 208, 142], // short    — green
  [112, 172, 232], // medium   — blue
  [192, 146, 242], // long     — violet
  [238, 124, 118], // sweeping — coral
];
// Tints sit on the xterm-256 colour cube, so they keep their hue on
// terminals without truecolor (dark muted tints all collapse to grey there).
const BG: [number, number, number][] = [
  [95, 95, 0],
  [0, 95, 0],
  [0, 0, 135],
  [95, 0, 95],
  [95, 0, 0],
];
// Text on the tints is always light, so it stays readable on light themes.
const TINT_FG: [number, number, number] = [238, 238, 238];
const DIM: [number, number, number] = [128, 128, 140];
const DRONE_FG: [number, number, number] = [250, 170, 70];
const SPARK = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

const NS_COLOR = "cadence";
const NS_SCORE = "cadence-score";
const PANEL_MODE = "cadence-sheet";
const PANEL_NAME = "*Rhythm Sheet*";
const SETTLE_MS = 140;
const MAX_BYTES = 1024 * 1024;
const DRONE_RUN = 3; // this many sentences in a row …
// … whose lengths differ by at most a quarter of the longest (min. 1 word):
// 6·7·6 drones, 4·1·1 does not, 20·22·18 does.

const ABBREV = new Set([
  "mr", "mrs", "ms", "dr", "st", "prof", "sr", "jr", "vs", "etc", "eg", "ie",
  "mt", "no", "fig", "vol", "ch", "approx", "inc", "ltd", "co",
]);

function bucketOf(words: number): Bucket {
  for (let i = 0; i < LIMITS.length; i++) if (words <= LIMITS[i]) return i as Bucket;
  return 4;
}

function bucketName(b: Bucket): string {
  return editor.t("bucket." + b);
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
      // surrogate pair: 4 bytes, the low half adds nothing
      b += 4;
      out[++i] = b;
      continue;
    } else b += 3;
  }
  out[text.length] = b;
  return out;
}

const NON_ASCII = /[^\x00-\x7f]/;

function utf8len(s: string): number {
  if (!NON_ASCII.test(s)) return s.length;
  return byteOffsets(s)[s.length];
}

const WORD_RE = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;

function countWords(s: string): number {
  WORD_RE.lastIndex = 0;
  let n = 0;
  while (WORD_RE.exec(s) !== null) n++;
  return n;
}

/** Is this line prose? Headings, fences, tables, rules, HTML and front
 *  matter fences are skipped; list items and quotes count as prose. */
function isStructural(line: string): boolean {
  const t = line.trim();
  return (
    t.startsWith("#") ||
    t.startsWith("|") ||
    t.startsWith("<") ||
    /^(-{3,}|\*{3,}|_{3,}|={3,})$/.test(t) ||
    /^!\[/.test(t)
  );
}

/** Where the prose of a line begins: skips list bullets and quote marks. */
function proseIndent(line: string): number {
  const m = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+)?/.exec(line);
  return m ? m[0].length : 0;
}

/** A sentence inside one paragraph, offsets in bytes from its start. */
interface RelSentence {
  rs: number;
  re: number;
  words: number;
  preview: string;
}

// Paragraph text -> its sentences. Typing changes one paragraph at a time,
// so on a long manuscript almost every paragraph comes from here.
let cache = new Map<string, RelSentence[]>();
let nextCache = new Map<string, RelSentence[]>();

function isSpace(c: string): boolean {
  return c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\u00a0";
}

/** Split one paragraph into sentences. */
function splitSentences(text: string): RelSentence[] {
  const hit = cache.get(text) ?? nextCache.get(text);
  if (hit) {
    nextCache.set(text, hit);
    return hit;
  }
  const bytes = NON_ASCII.test(text) ? byteOffsets(text) : null;
  const at = (i: number) => (bytes ? bytes[i] : i);
  const a = 0;
  const b = text.length;
  const out: RelSentence[] = [];
  let s = a;
  const push = (from: number, to: number) => {
    while (from < to && isSpace(text[from])) from++;
    while (to > from && isSpace(text[to - 1])) to--;
    if (to <= from) return;
    const chunk = text.slice(from, to);
    const words = countWords(chunk);
    if (words === 0) return;
    out.push({ rs: at(from), re: at(to), words, preview: chunk.replace(/\s+/g, " ") });
  };
  let i = a;
  while (i < b) {
    const ch = text[i];
    if (ch === "." || ch === "!" || ch === "?" || ch === "…") {
      let j = i + 1;
      // runs like "?!" or "..."
      while (j < b && /[.!?…]/.test(text[j])) j++;
      // closing quotes / brackets belong to the sentence
      while (j < b && /["'”’)\]»*_]/.test(text[j])) j++;
      if (j >= b || isSpace(text[j])) {
        let isAbbrev = false;
        if (ch === "." && j === i + 1) {
          // "Dr. Watson", "e.g. this", single initials like "J. R."
          let k = i - 1;
          while (k >= a && /[\p{L}.]/u.test(text[k])) k--;
          const word = text.slice(k + 1, i).replace(/\./g, "").toLowerCase();
          if (ABBREV.has(word) || (word.length === 1 && /\p{Lu}/u.test(text[i - 1]))) isAbbrev = true;
        }
        if (!isAbbrev) {
          push(s, j);
          s = j;
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  push(s, b);
  nextCache.set(text, out);
  return out;
}

function markDrones(sentences: Sentence[]): number {
  // Within one paragraph: a run of >= DRONE_RUN consecutive sentences whose
  // lengths all lie close together.
  let runs = 0;
  let i = 0;
  while (i < sentences.length) {
    let lo = sentences[i].words;
    let hi = lo;
    let j = i + 1;
    while (j < sentences.length) {
      const w = sentences[j].words;
      const nlo = Math.min(lo, w);
      const nhi = Math.max(hi, w);
      if (nhi - nlo > Math.max(1, Math.round(nhi * 0.25))) break;
      lo = nlo;
      hi = nhi;
      j++;
    }
    if (j - i >= DRONE_RUN) {
      for (let k = i; k < j; k++) sentences[k].drone = true;
      runs++;
      i = j;
    } else i++;
  }
  return runs;
}

function analyze(text: string): Analysis {
  const paragraphs: Paragraph[] = [];
  let inFence = false;
  let inFront = false;
  let pStart = -1; // char index
  let pStartByte = 0;
  let pLastLineByte = 0;
  let pEnd = -1;
  let pEndByte = 0;
  let pLine = 0;
  let line = 0;
  let pos = 0;
  let posByte = 0;

  const flush = () => {
    if (pStart < 0) return;
    const rel = splitSentences(text.slice(pStart, pEnd));
    if (rel.length > 0) {
      paragraphs.push({
        start: pStartByte,
        lastLineStart: pLastLineByte,
        end: pEndByte,
        line: pLine,
        sentences: rel.map((r) => ({
          start: pStartByte + r.rs,
          end: pStartByte + r.re,
          words: r.words,
          bucket: bucketOf(r.words),
          drone: false,
          preview: r.preview,
        })),
      });
    }
    pStart = -1;
  };

  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const raw = text.slice(pos, nl);
    const rawBytes = utf8len(raw);
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const t = l.trim();

    if (line === 0 && t === "---") inFront = true;
    else if (inFront) {
      if (t === "---" || t === "...") inFront = false;
    } else if (t.startsWith("```") || t.startsWith("~~~")) {
      flush();
      inFence = !inFence;
    } else if (inFence) {
      // code: not prose
    } else if (t === "" || isStructural(l)) {
      flush();
    } else {
      const indent = proseIndent(l);
      const isItem = indent > 0 && /^\s*(?:[-*+]|\d+[.)])\s/.test(l);
      if (isItem) flush(); // each list item is its own paragraph
      if (pStart < 0) {
        pStart = pos + indent;
        pStartByte = posByte + utf8len(l.slice(0, indent));
        pLine = line;
      }
      pLastLineByte = posByte;
      pEnd = pos + l.length;
      pEndByte = posByte + (l.length === raw.length ? rawBytes : rawBytes - 1);
    }
    if (inFront || inFence) flush();
    if (nl >= text.length) break;
    pos = nl + 1;
    posByte += rawBytes + 1;
    line++;
  }
  flush();
  // Keep only the paragraphs seen this pass.
  cache = nextCache;
  nextCache = new Map();

  const sentences: Sentence[] = [];
  let words = 0;
  let drones = 0;
  for (const p of paragraphs) {
    drones += markDrones(p.sentences);
    for (const s of p.sentences) {
      sentences.push(s);
      words += s.words;
    }
  }
  return { paragraphs, sentences, words, drones };
}

// ─── Per-buffer state ───────────────────────────────────────────────────────

type View = "full" | "score" | "color";
const VIEWS: View[] = ["full", "score", "color"];

interface State {
  view: View;
  analysis: Analysis | null;
  dirty: boolean;
  top: number; // first visible byte, from viewport_changed
  lo: number; // painted byte window
  hi: number;
  length: number;
}

// Long files are only decorated around what is on screen.
const PAINT_ALL_BELOW = 64 * 1024;
const PAINT_BEFORE = 4 * 1024;
const PAINT_AFTER = 24 * 1024;

const states = new Map<number, State>();
let settleTimer: number | null = null;
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
let panelSource: number | null = null;

function eligible(bufferId: number): boolean {
  const info = editor.getBufferInfo(bufferId);
  if (!info || info.is_virtual) {
    editor.setStatus(editor.t("status.not_prose"));
    return false;
  }
  if (info.length > MAX_BYTES) {
    editor.setStatus(editor.t("status.too_big"));
    return false;
  }
  return true;
}

async function refresh(bufferId: number): Promise<void> {
  const st = states.get(bufferId);
  if (!st) return;
  const info = editor.getBufferInfo(bufferId);
  if (!info) {
    states.delete(bufferId);
    return;
  }
  if (info.length > MAX_BYTES) {
    clear(bufferId);
    states.delete(bufferId);
    editor.setStatus(editor.t("status.too_big"));
    return;
  }
  const text = await editor.getBufferText(bufferId);
  st.length = info.length;
  st.analysis = analyze(text);
  st.dirty = false;
  paint(bufferId);
  if (panelSource === bufferId) renderPanel();
}

function clear(bufferId: number): void {
  editor.clearNamespace(bufferId, NS_COLOR);
  editor.clearVirtualTextNamespace(bufferId, NS_SCORE);
}

function scoreLine(p: Paragraph): StyledSegment[] {
  const segs: StyledSegment[] = [];
  segs.push({ text: "  ♪ ", style: { fg: DIM } });
  for (const s of p.sentences) {
    segs.push({ text: sparkChar(s.words), style: { fg: FG[s.bucket] } });
  }
  segs.push({ text: "  ", style: {} });
  p.sentences.forEach((s, i) => {
    if (i > 0) segs.push({ text: "·", style: { fg: DIM } });
    segs.push({ text: String(s.words), style: { fg: s.drone ? DRONE_FG : FG[s.bucket], bold: s.drone } });
  });
  const runs = countRuns(p.sentences);
  if (runs > 0) {
    segs.push({ text: "  ≈ " + editor.t("score.drone"), style: { fg: DRONE_FG, italic: true } });
  } else if (p.sentences.length >= 3) {
    const v = variety(p.sentences.map((s) => s.words));
    if (v >= 0.6) segs.push({ text: "  ✦ " + editor.t("score.lively"), style: { fg: DIM, italic: true } });
  }
  return segs;
}

/** One sparkline step per 5 words, the same scale in every paragraph. */
function sparkChar(words: number): string {
  return SPARK[Math.min(SPARK.length - 1, Math.floor((words - 1) / 5))];
}

function countRuns(ss: Sentence[]): number {
  let runs = 0;
  for (let i = 0; i < ss.length; i++) if (ss[i].drone && (i === 0 || !ss[i - 1].drone)) runs++;
  return runs;
}

function paint(bufferId: number): void {
  const st = states.get(bufferId);
  clear(bufferId);
  if (!st || !st.analysis) return;
  const a = st.analysis;
  let lo = 0;
  let hi = Number.MAX_SAFE_INTEGER;
  if (st.length > PAINT_ALL_BELOW) {
    lo = Math.max(0, st.top - PAINT_BEFORE);
    hi = st.top + PAINT_AFTER;
  }
  st.lo = lo;
  st.hi = hi;
  const paras = a.paragraphs.filter((p) => p.end >= lo && p.start <= hi);
  if (st.view === "full" || st.view === "color") {
    for (const p of paras)
    for (const s of p.sentences) {
      editor.addOverlay(bufferId, NS_COLOR, s.start, s.end, {
        bg: BG[s.bucket],
        fg: TINT_FG,
        underline: s.drone,
      });
    }
  }
  if (st.view === "full" || st.view === "score") {
    for (const p of paras) {
      const segs = scoreLine(p);
      const text = segs.map((x) => x.text).join("");
      const textOverlays: Record<string, unknown>[] = [];
      let off = 0;
      for (const sg of segs) {
        const n = editor.utf8ByteLength(sg.text);
        if (sg.style && (sg.style.fg || sg.style.bold || sg.style.italic)) {
          textOverlays.push({ start: off, end: off + n, ...sg.style });
        }
        off += n;
      }
      editor.addVirtualLine(bufferId, p.lastLineStart, text, { textOverlays }, false, NS_SCORE, 0);
    }
  }
}

function schedule(bufferId: number): void {
  const st = states.get(bufferId);
  if (!st) return;
  st.dirty = true;
  // Longer pause before re-reading a long manuscript.
  const delay = st.length > PAINT_ALL_BELOW ? SETTLE_MS * 3 : SETTLE_MS;
  if (settleTimer === null) settleTimer = editor.setTimeout(delay, "cadence_settle");
}

registerHandler("cadence_settle", async () => {
  settleTimer = null;
  for (const [id, st] of states) if (st.dirty) await refresh(id);
});

editor.on("after_insert", (d) => schedule(d.buffer_id));
editor.on("after_delete", (d) => schedule(d.buffer_id));
editor.on("buffer_modified", (d) => schedule(d.buffer_id));
editor.on("after_file_revert", (d) => schedule(d.buffer_id));
editor.on("viewport_changed", (d) => {
  const st = states.get(d.buffer_id);
  if (!st || st.length <= PAINT_ALL_BELOW) return;
  st.top = d.top_byte;
  const needBefore = st.lo > 0 && d.top_byte < st.lo + 1024;
  const needAfter = d.top_byte + 8 * 1024 > st.hi;
  if (needBefore || needAfter) paint(d.buffer_id);
});
editor.on("buffer_activated", (d) => {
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

// ─── Statistics ─────────────────────────────────────────────────────────────

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** Coefficient of variation of sentence lengths: 0 = metronome. */
function variety(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  const v = mean(xs.map((x) => (x - m) * (x - m)));
  return m > 0 ? Math.sqrt(v) / m : 0;
}

function varietyLabel(v: number): string {
  if (v < 0.3) return editor.t("variety.flat");
  if (v < 0.5) return editor.t("variety.steady");
  if (v < 0.8) return editor.t("variety.lively");
  return editor.t("variety.wild");
}

function summary(a: Analysis): string {
  const ws = a.sentences.map((s) => s.words);
  return editor.t("status.summary", {
    sentences: String(a.sentences.length),
    avg: mean(ws).toFixed(1),
    variety: varietyLabel(variety(ws)),
    drones: String(a.drones),
  });
}

// ─── Rhythm Sheet panel ─────────────────────────────────────────────────────

function sheetEntries(bufferId: number): TextPropertyEntry[] {
  const st = states.get(bufferId);
  const out: TextPropertyEntry[] = [];
  const info = editor.getBufferInfo(bufferId);
  const name = info?.path ? editor.pathBasename(info.path) : editor.t("sheet.untitled");
  out.push({ text: " ♪ " + editor.t("sheet.title") + " · " + name + "\n", style: { fg: FG[2], bold: true } });
  out.push({ text: " " + editor.t("sheet.subtitle") + "\n", style: { fg: DIM, italic: true } });
  if (!st || !st.analysis || st.analysis.sentences.length === 0) {
    out.push({ text: "\n " + editor.t("sheet.empty") + "\n", style: { fg: DIM } });
    return out;
  }
  const a = st.analysis;
  const ws = a.sentences.map((s) => s.words);
  const v = variety(ws);

  // Legend, two rows so it fits a half-width panel
  for (const row of [[0, 1, 2], [3, 4]]) {
    const legend: StyledSegment[] = [{ text: "  " }];
    for (const b of row) {
      const lo = b === 0 ? 1 : LIMITS[b - 1] + 1;
      const range = b === 4 ? `${lo}+` : `${lo}–${LIMITS[b]}`;
      legend.push({ text: "██", style: { fg: FG[b] } });
      legend.push({ text: ` ${bucketName(b as Bucket)} ${range}`.padEnd(18, " "), style: { fg: DIM } });
    }
    legend.push({ text: "\n" });
    out.push({ text: "", segments: legend });
  }

  const stats: [string, string][] = [
    [editor.t("sheet.sentences"), String(a.sentences.length)],
    [editor.t("sheet.words"), String(a.words)],
    [editor.t("sheet.average"), mean(ws).toFixed(1)],
    [editor.t("sheet.range"), `${Math.min(...ws)}–${Math.max(...ws)}`],
    [editor.t("sheet.variety"), `${v.toFixed(2)} · ${varietyLabel(v)}`],
    [editor.t("sheet.drones"), String(a.drones)],
  ];
  out.push({ text: "\n" });
  for (const [k, val] of stats) {
    out.push({
      text: "",
      segments: [
        { text: ("   " + k).padEnd(15, " "), style: { fg: DIM } },
        { text: val + "\n", style: { bold: true } },
      ],
    });
  }

  // Distribution across buckets
  const counts = [0, 0, 0, 0, 0];
  for (const s of a.sentences) counts[s.bucket]++;
  const dist: StyledSegment[] = [{ text: ("   " + editor.t("sheet.mix")).padEnd(15, " "), style: { fg: DIM } }];
  const W = 30;
  for (let b = 0; b < 5; b++) {
    const n = Math.round((counts[b] / a.sentences.length) * W);
    if (n > 0) dist.push({ text: "█".repeat(n), style: { fg: FG[b] } });
  }
  dist.push({ text: "\n" });
  out.push({ text: "", segments: dist });

  // One bar per sentence
  const maxW = Math.max(...ws);
  const BAR = 18;
  const scale = maxW > BAR ? BAR / maxW : 1;
  a.paragraphs.forEach((p, pi) => {
    out.push({
      text: `\n ¶ ${pi + 1}  ` + editor.t("sheet.line", { n: String(p.line + 1) }) + "\n",
      style: { fg: DIM },
    });
    for (const s of p.sentences) {
      const len = Math.max(1, Math.round(s.words * scale));
      const segs: StyledSegment[] = [
        { text: String(s.words).padStart(4, " ") + " ", style: { fg: s.drone ? DRONE_FG : DIM, bold: s.drone } },
        { text: "█".repeat(len), style: { fg: FG[s.bucket] } },
        { text: " ".repeat(BAR - len + 1) + (s.drone ? "≈ " : "  "), style: { fg: DRONE_FG } },
        { text: s.preview, style: { fg: DIM } },
      ];
      out.push({
        text: "",
        segments: segs,
        truncateToChars: 110,
        properties: { cadence_pos: s.start },
      });
      out.push({ text: "\n", properties: { cadence_pos: s.start } });
    }
  });
  out.push({ text: "\n " + editor.t("sheet.footer") + "\n", style: { fg: DIM, italic: true } });
  return out;
}

function renderPanel(): void {
  if (panelBufferId === null || panelSource === null) return;
  if (!editor.getBufferInfo(panelBufferId)) {
    panelBufferId = null;
    return;
  }
  editor.setVirtualBufferContent(panelBufferId, sheetEntries(panelSource));
}

function closePanel(): void {
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
}

async function enable(bufferId: number, view: View = "full"): Promise<State | null> {
  if (!eligible(bufferId)) return null;
  let st = states.get(bufferId);
  if (!st) {
    const vp = editor.getViewport();
    const top = vp && bufferId === editor.getActiveBufferId() ? vp.topByte : 0;
    st = { view, analysis: null, dirty: true, top, lo: 0, hi: 0, length: 0 };
    states.set(bufferId, st);
  }
  await refresh(bufferId);
  return st;
}

registerHandler("cadence_sheet", async () => {
  let bufferId = editor.getActiveBufferId();
  if (bufferId === panelBufferId) {
    closePanel();
    return;
  }
  const st = states.get(bufferId) ?? (await enable(bufferId));
  if (!st) return;
  panelSource = bufferId;
  const entries = sheetEntries(bufferId);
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
  if (st.analysis) editor.setStatus(summary(st.analysis));
});

registerHandler("cadence_sheet_close", () => closePanel());

registerHandler("cadence_sheet_goto", () => {
  if (panelBufferId === null || panelSource === null) return;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  const hit = props.find((p) => typeof p.cadence_pos === "number");
  if (!hit) return;
  const source = panelSource;
  closePanel();
  editor.showBuffer(source);
  editor.setBufferCursor(source, hit.cadence_pos as number);
});

// ─── Commands ───────────────────────────────────────────────────────────────

registerHandler("cadence_toggle", async () => {
  const bufferId = editor.getActiveBufferId();
  if (bufferId === panelBufferId) return;
  if (states.has(bufferId)) {
    states.delete(bufferId);
    clear(bufferId);
    editor.setStatus(editor.t("status.off"));
    return;
  }
  const st = await enable(bufferId);
  if (!st || !st.analysis) return;
  if (st.analysis.sentences.length === 0) editor.setStatus(editor.t("status.on_empty"));
  else editor.setStatus(editor.t("status.on") + " · " + summary(st.analysis));
});

registerHandler("cadence_cycle", async () => {
  const bufferId = editor.getActiveBufferId();
  let st = states.get(bufferId);
  if (!st) {
    st = (await enable(bufferId)) ?? undefined;
    if (!st) return;
  } else {
    st.view = VIEWS[(VIEWS.indexOf(st.view) + 1) % VIEWS.length];
    paint(bufferId);
  }
  editor.setStatus(editor.t("status.view_" + st.view));
});

registerHandler("cadence_next_drone", async () => {
  const bufferId = editor.getActiveBufferId();
  const st = states.get(bufferId) ?? (await enable(bufferId));
  if (!st || !st.analysis) return;
  const starts: { s: Sentence; count: number; words: number }[] = [];
  for (const p of st.analysis.paragraphs) {
    const ss = p.sentences;
    for (let i = 0; i < ss.length; i++) {
      if (!ss[i].drone || (i > 0 && ss[i - 1].drone)) continue;
      let j = i;
      while (j < ss.length && ss[j].drone) j++;
      const run = ss.slice(i, j).map((x) => x.words);
      starts.push({ s: ss[i], count: j - i, words: Math.round(mean(run)) });
    }
  }
  if (starts.length === 0) {
    editor.setStatus(editor.t("status.no_drones"));
    return;
  }
  const cur = editor.getCursorPosition();
  const idx = starts.findIndex((r) => r.s.start > cur);
  const next = idx >= 0 ? starts[idx] : starts[0];
  editor.setBufferCursor(bufferId, next.s.start);
  editor.setStatus(
    editor.t("status.drone_at", {
      i: String((idx >= 0 ? idx : 0) + 1),
      n: String(starts.length),
      count: String(next.count),
      words: String(next.words),
    }),
  );
});

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "cadence_toggle", null);
editor.registerCommand("%cmd.cycle", "%cmd.cycle_desc", "cadence_cycle", null);
editor.registerCommand("%cmd.sheet", "%cmd.sheet_desc", "cadence_sheet", null);
editor.registerCommand("%cmd.next_drone", "%cmd.next_drone_desc", "cadence_next_drone", null);

editor.defineMode(
  PANEL_MODE,
  [
    ["q", "cadence_sheet_close"],
    ["Escape", "cadence_sheet_close"],
    ["Return", "cadence_sheet_goto"],
  ],
  true,
  false,
  true,
);

// ─── Settings ───────────────────────────────────────────────────────────────

editor.defineConfigBoolean("auto_enable", {
  default: false,
  description: "Turn Cadence on automatically for prose files (.md, .markdown, .txt, .fountain, .org, .rst, .adoc).",
});

const PROSE_EXT = /\.(md|markdown|mdx|txt|text|fountain|org|rst|adoc)$/i;

function autoEnable(bufferId: number, path: string): void {
  const cfg = (editor.getPluginConfig() ?? {}) as { auto_enable?: boolean };
  if (cfg.auto_enable !== true || !PROSE_EXT.test(path) || states.has(bufferId)) return;
  void enable(bufferId);
}

editor.on("after_file_open", (d) => autoEnable(d.buffer_id, d.path));
for (const b of editor.listBuffers()) {
  if (!b.is_virtual && b.path) autoEnable(b.id, b.path);
}

editor.debug("Cadence plugin loaded");
