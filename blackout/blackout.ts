/// <reference path="./lib/fresh.d.ts" />

// Blackout — make blackout poetry out of any page of text.
//
// Open a page you did not write (a chapter of an old novel, a news story,
// a manual, your own abandoned draft) and press Space on the words you want
// to keep. Everything else disappears under marker ink, a line at a time,
// until only your poem is left standing on the page. Only the line under
// the cursor is lit, like a torch on a page of redactions, so you can read
// what you are choosing from.
//
// The plugin never picks a word and never edits the source text. It is a
// marker pen: the choosing — which is the whole art form — is yours.
//
// Kept words are tracked with editor markers, so they survive edits made
// outside the mode, and are remembered per file between sessions.

const editor = getEditor();

type RGB = [number, number, number];

const NS = "blackout";
const MODE = "blackout";
const STATE_NS = "blackout";
const MAX_CHARS = 400_000;
const MAX_LINES = 20_000;

type Ink = "marker" | "redact" | "erasure";
const INKS: Ink[] = ["marker", "redact", "erasure"];

/** What the ink looks like for each style. */
const INK_STYLE: Record<Ink, { ch: string; fg: RGB | null }> = {
  // Felt-tip marker: dense black bars that read as ink on a dark terminal.
  marker: { ch: "█", fg: [8, 8, 10] },
  // Government redaction: grey bars, like a declassified memo.
  redact: { ch: "█", fg: [92, 96, 106] },
  // Erasure: the words are simply gone; only white space remains.
  erasure: { ch: " ", fg: null },
};

/** Kept words sit on a scrap of paper so they shine through the ink. */
const PAPER_BG: RGB = [238, 230, 206];
const PAPER_FG: RGB = [22, 20, 18];
const DIM: RGB = [118, 122, 134];
const ERASURE_FG: RGB = [250, 246, 232];

interface Word {
  s: number; // byte start
  e: number; // byte end
  cs: number; // char start (JS string index)
  ce: number; // char end
  line: number;
}

interface Line {
  s: number; // byte start
  e: number; // byte end (exclusive, before "\n")
  cs: number;
  ce: number;
}

interface Page {
  text: string;
  lines: Line[];
  words: Word[];
  byStart: Map<number, number>; // byte start -> word index
}

interface BufState {
  active: boolean;
  ink: Ink;
  preview: boolean; // true: no torch, the finished page
  seq: number; // marker key counter
}

const states = new Map<number, BufState>();
let priorMode: string | null = null;
let modeOwner: number | null = null;

// ─── Text scanning ──────────────────────────────────────────────────────────

function utf8Len(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

let WORD_CHAR: RegExp;
try {
  WORD_CHAR = new RegExp("[\\p{L}\\p{N}]", "u");
} catch (_e) {
  WORD_CHAR = /[A-Za-z0-9À-ɏͰ-ϿЀ-ӿ]/;
}
/** Apostrophes and hyphens join a word only between two word characters. */
const JOINERS = new Set(["'", "’", "-"]);

/** One pass over the text: byte offsets of every line and every word. */
function scan(text: string): Page {
  const lines: Line[] = [];
  const words: Word[] = [];
  const byStart = new Map<number, number>();
  let b = 0;
  let lineS = 0;
  let lineCs = 0;
  let wS = -1;
  let wCs = -1;
  const chars: { c: string; b: number; i: number }[] = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const c = String.fromCodePoint(cp);
    chars.push({ c, b, i });
    b += utf8Len(cp);
    i += c.length;
  }
  const total = b;
  const isWord = (k: number): boolean => k >= 0 && k < chars.length && WORD_CHAR.test(chars[k].c);
  const closeWord = (k: number) => {
    if (wS < 0) return;
    const e = k < chars.length ? chars[k].b : total;
    const ce = k < chars.length ? chars[k].i : text.length;
    byStart.set(wS, words.length);
    words.push({ s: wS, e, cs: wCs, ce, line: lines.length });
    wS = -1;
  };
  for (let k = 0; k < chars.length; k++) {
    const { c, b: cb, i } = chars[k];
    if (c === "\n") {
      closeWord(k);
      lines.push({ s: lineS, e: cb, cs: lineCs, ce: i });
      lineS = cb + 1;
      lineCs = i + 1;
      continue;
    }
    const w = WORD_CHAR.test(c) || (JOINERS.has(c) && wS >= 0 && isWord(k + 1));
    if (w && wS < 0) {
      wS = cb;
      wCs = i;
    } else if (!w && wS >= 0) {
      closeWord(k);
    }
  }
  closeWord(chars.length);
  lines.push({ s: lineS, e: total, cs: lineCs, ce: text.length });
  return { text, lines, words, byStart };
}

function wordAt(page: Page, byte: number): number {
  // Binary search for the last word starting at or before `byte`.
  let lo = 0;
  let hi = page.words.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (page.words[mid].s <= byte) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best >= 0 && byte <= page.words[best].e) return best;
  return -1;
}

// ─── Kept words (markers) ───────────────────────────────────────────────────

interface MarkerHit {
  id: string;
  start: number;
  end: number;
}

function markersOf(buf: number): MarkerHit[] {
  const len = editor.getBufferLength(buf);
  const raw = editor.queryMarkers(buf, 0, len + 1) as MarkerHit[] | null;
  if (!raw) return [];
  return raw.filter((m) => typeof m.id === "string" && m.id.startsWith("bo:"));
}

/** Word indexes currently kept, after markers have followed any edits. */
function keptSet(buf: number, page: Page): Set<number> {
  const kept = new Set<number>();
  for (const m of markersOf(buf)) {
    const wi = page.byStart.get(m.start);
    if (wi !== undefined && page.words[wi].e === m.end) kept.add(wi);
    else editor.deleteMarker(buf, m.id); // the word was edited away
  }
  return kept;
}

function stateKey(path: string): string {
  return path || "";
}

function persist(buf: number, page: Page, kept: Set<number>, st: BufState) {
  const path = editor.getBufferPath(buf);
  if (!path) return;
  const ws = [...kept].sort((a, b) => a - b).map((i) => {
    const w = page.words[i];
    return [w.s, w.e, page.text.slice(w.cs, w.ce)];
  });
  editor.stateSet(STATE_NS, stateKey(path), JSON.stringify({ v: 1, ink: st.ink, words: ws }));
}

/** Re-create markers from the saved state; returns how many no longer fit. */
function restore(buf: number, page: Page, st: BufState): number {
  const path = editor.getBufferPath(buf);
  if (!path || markersOf(buf).length > 0) return 0;
  const raw = editor.stateGet(STATE_NS, stateKey(path));
  if (!raw) return 0;
  let lost = 0;
  try {
    const data = JSON.parse(raw) as { ink?: Ink; words?: [number, number, string][] };
    if (data.ink && INKS.includes(data.ink)) st.ink = data.ink;
    for (const [s, e, word] of data.words ?? []) {
      const wi = page.byStart.get(s);
      const w = wi !== undefined ? page.words[wi] : null;
      if (w && w.e === e && page.text.slice(w.cs, w.ce) === word) {
        editor.createMarker(buf, "bo:" + st.seq++, s, e, null);
      } else lost++;
    }
  } catch (_e) {
    return 0;
  }
  return lost;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

async function readPage(buf: number): Promise<Page | null> {
  const text = await editor.getBufferText(buf);
  if (text.length > MAX_CHARS) return null;
  const page = scan(text);
  if (page.lines.length > MAX_LINES) return null;
  return page;
}

function inkFor(st: BufState, text: string): { rep: string; fg: RGB | null } {
  const style = INK_STYLE[st.ink];
  const width = Math.max(0, editor.stringWidth(text));
  return { rep: style.ch.repeat(width), fg: style.fg };
}

function render(buf: number, page: Page, kept: Set<number>, st: BufState) {
  editor.clearConcealNamespace(buf, NS);
  editor.clearNamespace(buf, NS);
  if (!st.active) return;

  // Group kept words by line.
  const perLine = new Map<number, Word[]>();
  for (const wi of [...kept].sort((a, b) => a - b)) {
    const w = page.words[wi];
    let arr = perLine.get(w.line);
    if (!arr) perLine.set(w.line, (arr = []));
    arr.push(w);
  }

  const total = page.lines.length;
  for (let li = 0; li < total; li++) {
    const line = page.lines[li];
    if (line.e <= line.s) continue;
    // The torch: a line's ink lifts while the cursor is on it (including
    // the newline, so the end of the line counts).
    const scopeEnd = line.e + 1;
    const gaps: { s: number; e: number; cs: number; ce: number }[] = [];
    let cur = line.s;
    let curC = line.cs;
    for (const w of perLine.get(li) ?? []) {
      if (w.s > cur) gaps.push({ s: cur, e: w.s, cs: curC, ce: w.cs });
      cur = w.e;
      curC = w.ce;
    }
    if (line.e > cur) gaps.push({ s: cur, e: line.e, cs: curC, ce: line.ce });

    for (const g of gaps) {
      const slice = page.text.slice(g.cs, g.ce);
      const { rep, fg } = inkFor(st, slice);
      const overlays = fg && rep.length > 0
        ? [{ start: 0, end: utf8Bytes(rep), fg }]
        : null;
      if (st.preview) {
        editor.addConceal(buf, NS, g.s, g.e, rep, null, null, null, false, overlays);
      } else {
        editor.addConceal(buf, NS, g.s, g.e, rep, "unless-cursor-in", line.s, scopeEnd, false, overlays);
        // Under the torch, the words you have not chosen fade back.
        editor.addOverlay(buf, NS, g.s, g.e, { fg: DIM, italic: false });
      }
    }
  }

  for (const wi of kept) {
    const w = page.words[wi];
    if (st.ink === "erasure") {
      editor.addOverlay(buf, NS, w.s, w.e, { fg: ERASURE_FG, bold: true });
    } else {
      editor.addOverlay(buf, NS, w.s, w.e, { fg: PAPER_FG, bg: PAPER_BG, bold: true });
    }
  }
}

function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    n += utf8Len(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return n;
}

// ─── The poem ───────────────────────────────────────────────────────────────

/** The kept words read in order, one poem line per source line, with a
 *  stanza break wherever the source had a blank line between them. */
function poemOf(page: Page, kept: Set<number>): string {
  const order = [...kept].sort((a, b) => a - b);
  const out: string[] = [];
  let prevLine = -1;
  let cur: string[] = [];
  const blankBetween = (a: number, b: number): boolean => {
    for (let l = a + 1; l < b; l++) {
      const ln = page.lines[l];
      if (page.text.slice(ln.cs, ln.ce).trim() === "") return true;
    }
    return false;
  };
  for (const wi of order) {
    const w = page.words[wi];
    const word = page.text.slice(w.cs, w.ce);
    if (w.line !== prevLine && cur.length > 0) {
      out.push(cur.join(" "));
      if (blankBetween(prevLine, w.line)) out.push("");
      cur = [];
    }
    cur.push(word);
    prevLine = w.line;
  }
  if (cur.length > 0) out.push(cur.join(" "));
  return out.join("\n");
}

/** The whole page as plain text with the ink drawn in, ready to share. */
function inkedPage(page: Page, kept: Set<number>, st: BufState): string {
  const keptChars: [number, number][] = [...kept]
    .sort((a, b) => a - b)
    .map((i) => [page.words[i].cs, page.words[i].ce]);
  const ch = INK_STYLE[st.ink].ch;
  let out = "";
  let k = 0;
  for (let i = 0; i < page.text.length; ) {
    while (k < keptChars.length && keptChars[k][1] <= i) k++;
    const cp = page.text.codePointAt(i)!;
    const c = String.fromCodePoint(cp);
    if (c === "\n") out += "\n";
    else if (k < keptChars.length && keptChars[k][0] <= i && i < keptChars[k][1]) out += c;
    else out += ch.repeat(Math.max(0, editor.charWidth(cp)));
    i += c.length;
  }
  return out.replace(/[ \t]+$/gm, "");
}

// ─── Status ─────────────────────────────────────────────────────────────────

function status(page: Page, kept: Set<number>, st: BufState, lead?: string) {
  const n = kept.size;
  const total = page.words.length;
  const pct = total > 0 ? ((n * 100) / total).toFixed(1) : "0";
  const parts = [
    lead ?? editor.t("status.title"),
    editor.t("status.count", { n: String(n), total: String(total), pct }),
    editor.t("ink." + st.ink),
  ];
  if (st.preview) parts.push(editor.t("status.preview"));
  parts.push(editor.t("status.keys"));
  editor.setStatus(parts.join(" · "));
}

// ─── Mode plumbing ──────────────────────────────────────────────────────────

function stateFor(buf: number): BufState {
  let st = states.get(buf);
  if (!st) {
    st = { active: false, ink: "marker", preview: false, seq: 1 };
    states.set(buf, st);
  }
  return st;
}

function enterMode(buf: number) {
  if (modeOwner === null) priorMode = editor.getEditorMode();
  modeOwner = buf;
  editor.setEditorMode(MODE);
}

function leaveMode() {
  if (modeOwner === null) return;
  modeOwner = null;
  editor.setEditorMode(priorMode);
  priorMode = null;
}

/** Load the page for the active buffer when it is in blackout. */
async function current(): Promise<{ buf: number; page: Page; kept: Set<number>; st: BufState } | null> {
  const buf = editor.getActiveBufferId();
  const st = states.get(buf);
  if (!st || !st.active) {
    editor.setStatus(editor.t("status.not_active"));
    return null;
  }
  const page = await readPage(buf);
  if (!page) {
    editor.setStatus(editor.t("status.too_big"));
    return null;
  }
  return { buf, page, kept: keptSet(buf, page), st };
}

async function toggle(): Promise<void> {

  const buf = editor.getActiveBufferId();
  const st = stateFor(buf);
  if (st.active) {
    const page = await readPage(buf);
    st.active = false;
    if (page) {
      const kept = keptSet(buf, page);
      persist(buf, page, kept, st);
      render(buf, page, kept, st);
      editor.setStatus(editor.t("status.off", { n: String(kept.size) }));
    } else {
      render(buf, scan(""), new Set(), st);
      editor.setStatus(editor.t("status.off", { n: "0" }));
    }
    leaveMode();
    return;
  }
  const page = await readPage(buf);
  if (!page) {
    editor.setStatus(editor.t("status.too_big"));
    return;
  }
  if (page.words.length === 0) {
    editor.setStatus(editor.t("status.empty"));
    return;
  }
  st.active = true;
  const lost = restore(buf, page, st);
  const kept = keptSet(buf, page);
  render(buf, page, kept, st);
  enterMode(buf);
  if (lost > 0) status(page, kept, st, editor.t("status.lost", { n: String(lost) }));
  else if (kept.size > 0) status(page, kept, st, editor.t("status.resumed"));
  else status(page, kept, st, editor.t("status.start"));
}
registerHandler("blackout_toggle", toggle);

registerHandler("blackout_keep", async () => {
  const c = await current();
  if (!c) return;
  const { buf, page, kept, st } = c;
  const wi = wordAt(page, editor.getCursorPosition());
  if (wi < 0) {
    editor.setStatus(editor.t("status.no_word"));
    return;
  }
  const w = page.words[wi];
  const word = page.text.slice(w.cs, w.ce);
  let lead: string;
  if (kept.has(wi)) {
    for (const m of markersOf(buf)) if (m.start === w.s) editor.deleteMarker(buf, m.id);
    kept.delete(wi);
    lead = editor.t("status.inked", { word });
  } else {
    editor.createMarker(buf, "bo:" + st.seq++, w.s, w.e, null);
    kept.add(wi);
    lead = editor.t("status.kept", { word });
  }
  render(buf, page, kept, st);
  persist(buf, page, kept, st);
  // Step to the next word so a run of keeps is just Space, Space, Space.
  if (wi + 1 < page.words.length && page.words[wi + 1].line === w.line && kept.has(wi)) {
    editor.setBufferCursor(buf, page.words[wi + 1].s);
  }
  status(page, kept, st, lead);
});

async function step(dir: 1 | -1) {
  const c = await current();
  if (!c) return;
  const { buf, page } = c;
  const pos = editor.getCursorPosition();
  const words = page.words;
  if (words.length === 0) return;
  let target = -1;
  if (dir > 0) {
    for (let i = 0; i < words.length; i++) if (words[i].s > pos) { target = i; break; }
  } else {
    for (let i = words.length - 1; i >= 0; i--) if (words[i].s < pos) {
      // Inside a word: jump to its start; at its start: the previous word.
      target = i;
      break;
    }
  }
  if (target >= 0) editor.setBufferCursor(buf, words[target].s);
}
registerHandler("blackout_next_word", () => step(1));
registerHandler("blackout_prev_word", () => step(-1));

async function stepKept(dir: 1 | -1) {
  const c = await current();
  if (!c) return;
  const { buf, page, kept, st } = c;
  const pos = editor.getCursorPosition();
  const order = [...kept].sort((a, b) => a - b).map((i) => page.words[i].s);
  if (order.length === 0) {
    status(page, kept, st, editor.t("status.none_kept"));
    return;
  }
  const t = dir > 0 ? order.find((s) => s > pos) ?? order[0] : [...order].reverse().find((s) => s < pos) ?? order[order.length - 1];
  editor.setBufferCursor(buf, t);
}
registerHandler("blackout_next_kept", () => stepKept(1));
registerHandler("blackout_prev_kept", () => stepKept(-1));

registerHandler("blackout_preview", async () => {
  const c = await current();
  if (!c) return;
  c.st.preview = !c.st.preview;
  render(c.buf, c.page, c.kept, c.st);
  status(c.page, c.kept, c.st, editor.t(c.st.preview ? "status.preview_on" : "status.preview_off"));
});

registerHandler("blackout_ink", async () => {
  const c = await current();
  if (!c) return;
  c.st.ink = INKS[(INKS.indexOf(c.st.ink) + 1) % INKS.length];
  render(c.buf, c.page, c.kept, c.st);
  persist(c.buf, c.page, c.kept, c.st);
  status(c.page, c.kept, c.st, editor.t("status.ink_now", { ink: editor.t("ink." + c.st.ink) }));
});

registerHandler("blackout_copy", async () => {
  const c = await current();
  if (!c) return;
  if (c.kept.size === 0) {
    status(c.page, c.kept, c.st, editor.t("status.none_kept"));
    return;
  }
  editor.copyToClipboard(poemOf(c.page, c.kept));
  status(c.page, c.kept, c.st, editor.t("status.copied", { n: String(c.kept.size) }));
});

registerHandler("blackout_export", async () => {
  const c = await current();
  if (!c) return;
  if (c.kept.size === 0) {
    status(c.page, c.kept, c.st, editor.t("status.none_kept"));
    return;
  }
  const src = editor.getBufferPath(c.buf);
  const dir = src ? editor.pathDirname(src) : editor.getCwd();
  const base = src ? editor.pathBasename(src).replace(/\.[^.]*$/, "") : "untitled";
  const out = editor.pathJoin(dir, base + ".blackout.txt");
  const body = [
    poemOf(c.page, c.kept),
    "",
    "",
    editor.t("export.from", { source: src ? editor.pathBasename(src) : base }),
    "",
    inkedPage(c.page, c.kept, c.st),
    "",
  ].join("\n");
  if (!editor.writeFile(out, body)) {
    editor.setStatus(editor.t("status.export_failed", { path: out }));
    return;
  }
  editor.openFile(out, 1, 1);
  editor.setStatus(editor.t("status.exported", { path: editor.pathBasename(out) }));
});

registerHandler("blackout_clear", async () => {
  const c = await current();
  if (!c) return;
  const n = c.kept.size;
  for (const m of markersOf(c.buf)) editor.deleteMarker(c.buf, m.id);
  c.kept.clear();
  render(c.buf, c.page, c.kept, c.st);
  persist(c.buf, c.page, c.kept, c.st);
  status(c.page, c.kept, c.st, editor.t("status.cleared", { n: String(n) }));
});

registerHandler("blackout_done", async () => {
  const buf = editor.getActiveBufferId();
  const st = states.get(buf);
  if (st && st.active) {
    await toggle();
  } else leaveMode();
});

// ─── Keys & commands ────────────────────────────────────────────────────────

editor.defineMode(MODE, [
  ["Space", "blackout_keep"],
  ["Enter", "blackout_keep"],
  ["Return", "blackout_keep"],
  ["Tab", "blackout_next_word"],
  ["BackTab", "blackout_prev_word"],
  ["S-Tab", "blackout_prev_word"],
  ["n", "blackout_next_kept"],
  ["N", "blackout_prev_kept"],
  ["v", "blackout_preview"],
  ["i", "blackout_ink"],
  ["y", "blackout_copy"],
  ["e", "blackout_export"],
  ["X", "blackout_clear"],
  ["q", "blackout_done"],
  ["Escape", "blackout_done"],
], true, false, true);

// Keep the key mode with the page it belongs to.
editor.on("buffer_activated", (d) => {
  const st = states.get(d.buffer_id);
  if (st && st.active) enterMode(d.buffer_id);
  else if (modeOwner !== null) leaveMode();
});

editor.on("buffer_closed", (d) => {
  states.delete(d.buffer_id);
  if (modeOwner === d.buffer_id) leaveMode();
});

// If the text changes underneath (an outside edit, a revert), redraw.
editor.on("buffer_modified", async (d) => {
  const st = states.get(d.buffer_id);
  if (!st || !st.active) return;
  const page = await readPage(d.buffer_id);
  if (page) render(d.buffer_id, page, keptSet(d.buffer_id, page), st);
});

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "blackout_toggle", null);
editor.registerCommand("%cmd.keep", "%cmd.keep_desc", "blackout_keep", null);
editor.registerCommand("%cmd.preview", "%cmd.preview_desc", "blackout_preview", null);
editor.registerCommand("%cmd.ink", "%cmd.ink_desc", "blackout_ink", null);
editor.registerCommand("%cmd.copy", "%cmd.copy_desc", "blackout_copy", null);
editor.registerCommand("%cmd.export", "%cmd.export_desc", "blackout_export", null);
editor.registerCommand("%cmd.clear", "%cmd.clear_desc", "blackout_clear", null);
