/// <reference path="./lib/fresh.d.ts" />

// Corkboard — your manuscript as index cards pinned to a board.
//
// Scrivener's corkboard is the feature novelists miss most when they move to
// plain text: every scene on a card, chapters as rows, and the freedom to
// pick a card up and put it somewhere else. This plugin brings that to Fresh.
//
//   • Markdown: the shallowest heading level is a chapter (a row on the
//     board), the next level is a scene (a card). With only one level, every
//     heading is a card.
//   • Fountain: `#` sections are chapters, scene headings (INT./EXT.) are
//     cards and `= synopsis` lines are written on the card.
//
// Moving a card moves the real text, as a single undo step. The board never
// writes a word of your story: the synopsis on a card is either the one you
// wrote, or your own first sentence.

const editor = getEditor();

// ─── Model ──────────────────────────────────────────────────────────────────

type Status = "" | "idea" | "draft" | "revise" | "done";
const STATUSES: Status[] = ["", "idea", "draft", "revise", "done"];
const STATUS_RE = /(^|\s)#(idea|draft|revise|done)\b/i;

interface Span {
  start: number; // UTF-16 index into the source text
  end: number; // exclusive
}

interface Card extends Span {
  title: string;
  slug: string; // Fountain: "INT · NIGHT", shown on the card's top edge
  synopsis: string; // as written by the author (`= …` or `<!-- … -->`)
  firstLine: string; // the author's own first sentence, used when no synopsis
  words: number;
  status: Status;
  group: number; // index into groups
  headLine: Span; // the heading line itself, for status edits
  line: number; // 0-based line of the heading in the source
}

interface Group extends Span {
  title: string; // "" for cards that come before the first chapter
  cards: number[]; // indices into cards
  words: number;
}

interface Board {
  cards: Card[];
  groups: Group[];
  words: number;
  kind: "markdown" | "fountain";
}

interface Head {
  start: number;
  lineEnd: number; // index of the newline (or text end)
  next: number; // start of the next line
  level: number; // 1..6 for markdown/sections, 100 for fountain scenes
  title: string;
  line: number;
}

const FOUNTAIN_SCENE = /^(?:\.(?!\.)\S|(?:INT|EXT|EST|INT\.?\/EXT|I\/E)[ .])/i;

function stripStatus(s: string): string {
  return s.replace(/(^|\s)#(idea|draft|revise|done)\b/gi, "").replace(/\s+/g, " ").trim();
}

function statusOf(s: string): Status {
  const m = STATUS_RE.exec(s);
  return m ? (m[2].toLowerCase() as Status) : "";
}

function countWords(s: string): number {
  const m = s.match(/[\p{L}\p{N}][\p{L}\p{N}'’\-]*/gu);
  return m ? m.length : 0;
}

function firstSentence(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const m = /^(.+?[.!?…]["”’)]?)(\s|$)/.exec(text);
  return (m ? m[1] : text).trim();
}

/** Fountain scene headings: the location is the title, INT/EXT and the time go on the card's edge. */
function sceneTitle(raw: string, scene: boolean): { title: string; slug: string } {
  if (!scene) return { title: raw || "·", slug: "" };
  const m = /^(INT\.?\/EXT|I\/E|INT|EXT|EST)\.?\s+(.*?)(?:\s+-\s+([^-]+))?$/i.exec(raw);
  if (!m) return { title: raw || "·", slug: "" };
  const io = m[1].toUpperCase().replace(/\.$/, "");
  return { title: m[2] || raw, slug: m[3] ? io + " · " + m[3].trim().toUpperCase() : io };
}

function isFountain(path: string): boolean {
  return /\.(fountain|spmd)$/i.test(path);
}

function parse(text: string, fountain: boolean): Board {
  // 1. Find heading lines (skipping fenced code in markdown).
  const heads: Head[] = [];
  let pos = 0;
  let line = 0;
  let fence: string | null = null;
  let prevBlank = true;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = text.length;
    const raw = text.slice(pos, nl).replace(/\r$/, "");
    const trimmed = raw.trim();
    if (!fountain) {
      const f = /^(```|~~~)/.exec(trimmed);
      if (f) {
        if (fence === null) fence = f[1];
        else if (trimmed.startsWith(fence)) fence = null;
      } else if (fence === null) {
        const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
        if (h) heads.push({ start: pos, lineEnd: nl, next: nl + 1, level: h[1].length, title: h[2], line });
      }
    } else {
      const sec = /^(#{1,6})\s*(.*)$/.exec(raw);
      if (sec) {
        heads.push({ start: pos, lineEnd: nl, next: nl + 1, level: sec[1].length, title: sec[2].trim(), line });
      } else if (prevBlank && FOUNTAIN_SCENE.test(trimmed) && !/^\.\./.test(trimmed)) {
        const title = trimmed.replace(/^\./, "").replace(/\s*#[^#\s]+#\s*$/, "");
        heads.push({ start: pos, lineEnd: nl, next: nl + 1, level: 100, title, line });
      }
    }
    prevBlank = trimmed === "";
    if (nl >= text.length) break;
    pos = nl + 1;
    line++;
  }

  // 2. Decide which levels are chapters and which are cards.
  let groupLevel = -1;
  let cardLevel: number;
  if (fountain) {
    cardLevel = 100;
    const secs = heads.filter((h) => h.level < 100).map((h) => h.level);
    if (secs.length) groupLevel = Math.min(...secs);
    if (!heads.some((h) => h.level === 100) && secs.length) {
      // A treatment with sections only: the sections are the cards.
      cardLevel = groupLevel;
      groupLevel = -1;
    }
  } else {
    const levels = [...new Set(heads.map((h) => h.level))].sort((a, b) => a - b);
    if (levels.length === 0) return { cards: [], groups: [], words: countWords(text), kind: "markdown" };
    if (levels.length === 1) cardLevel = levels[0];
    else {
      groupLevel = levels[0];
      cardLevel = levels[1];
      // A single "# Title" over a document of chapters is a title, not a
      // chapter: then chapters are the rows and their children the cards.
      if (heads.filter((h) => h.level === levels[0]).length === 1 && levels.length >= 3) {
        groupLevel = levels[1];
        cardLevel = levels[2];
      }
    }
  }

  // 3. Build groups and cards. A card runs until the next card or chapter
  //    heading (deeper headings stay inside it), a chapter until the next
  //    chapter heading.
  const cards: Card[] = [];
  const groups: Group[] = [];
  const isBoundary = (h: Head) => h.level === cardLevel || h.level === groupLevel || h.level < Math.min(cardLevel, groupLevel < 0 ? 999 : groupLevel);
  const boundaries = heads.filter(isBoundary);
  const endAfter = (i: number, pred: (h: Head) => boolean): number => {
    for (let j = i + 1; j < boundaries.length; j++) if (pred(boundaries[j])) return boundaries[j].start;
    return text.length;
  };
  let current = -1;
  for (let i = 0; i < boundaries.length; i++) {
    const h = boundaries[i];
    if (h.level === groupLevel || (h.level < cardLevel && h.level !== groupLevel && groupLevel >= 0 && h.level < groupLevel)) {
      if (h.level !== groupLevel) continue; // a document title above the chapters
      groups.push({ start: h.start, end: endAfter(i, (x) => x.level <= groupLevel), title: stripStatus(h.title), cards: [], words: 0 });
      current = groups.length - 1;
    } else if (h.level === cardLevel) {
      if (current < 0) {
        groups.push({ start: h.start, end: h.start, title: "", cards: [], words: 0 });
        current = 0;
      }
      const end = endAfter(i, () => true);
      const body = text.slice(h.next > end ? end : h.next, end);
      let synopsis = "";
      const prose: string[] = [];
      let inComment = false;
      for (const l of body.split("\n")) {
        const t = l.trim();
        if (inComment) {
          if (t.includes("-->")) inComment = false;
          continue;
        }
        const syn = /^=(?!=)\s*(.*)$/.exec(t) ?? /^<!--\s*(.*?)\s*-->$/.exec(t);
        if (syn) {
          if (!synopsis) synopsis = syn[1];
          continue;
        }
        if (t.startsWith("<!--")) {
          inComment = !t.includes("-->");
          continue;
        }
        if (/^#{1,6}\s/.test(t) || /^\[\[.*\]\]$/.test(t)) continue;
        prose.push(l);
      }
      const proseText = prose.join("\n");
      const words = countWords(proseText);
      cards.push({
        start: h.start,
        end,
        ...sceneTitle(stripStatus(h.title), h.level === 100),
        synopsis: stripStatus(synopsis),
        firstLine: firstSentence(proseText.replace(/^[>*\-\s]+/gm, "")),
        words,
        status: statusOf(h.title) || statusOf(synopsis),
        group: current,
        headLine: { start: h.start, end: h.lineEnd },
        line: h.line,
      });
      groups[current].cards.push(cards.length - 1);
      groups[current].words += words;
      groups[current].end = Math.max(groups[current].end, end);
    }
  }
  const words = cards.reduce((a, c) => a + c.words, 0);
  return { cards, groups, words, kind: fountain ? "fountain" : "markdown" };
}

// ─── Text helpers ───────────────────────────────────────────────────────────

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

function cellWidth(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (c === 0) return 0;
  if (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  )
    return 2;
  return 1;
}

function width(s: string): number {
  let w = 0;
  for (const ch of s) w += cellWidth(ch);
  return w;
}

/** Truncate to `w` cells (with an ellipsis) and pad to exactly `w`. */
function fit(s: string, w: number): string {
  if (width(s) <= w) return s + " ".repeat(w - width(s));
  let out = "";
  let used = 0;
  for (const ch of s) {
    const cw = cellWidth(ch);
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return out + "…" + " ".repeat(Math.max(0, w - used - 1));
}

/** Word-wrap into at most `rows` lines of `w` cells; the last one gets "…". */
function wrap(s: string, w: number, rows: number): string[] {
  const words = s.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i];
    const cand = cur ? cur + " " + word : word;
    if (width(cand) <= w) {
      cur = cand;
      continue;
    }
    if (cur) lines.push(cur);
    cur = word;
    if (lines.length === rows) break;
  }
  if (lines.length < rows && cur) {
    lines.push(cur);
    cur = "";
    i = words.length;
  }
  if (lines.length > rows) lines.length = rows;
  if (i < words.length && lines.length) {
    const last = lines.length - 1;
    lines[last] = width(lines[last]) + 1 <= w ? lines[last] + "…" : fit(lines[last], w).trimEnd();
  }
  return lines.map((l) => fit(l, w));
}

function fmtNum(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// ─── Rendering ──────────────────────────────────────────────────────────────

type RGB = [number, number, number];
const STATUS_FG: Record<Status, RGB> = {
  "": [125, 125, 135],
  idea: [110, 165, 255],
  draft: [235, 195, 80],
  revise: [240, 115, 90],
  done: [110, 205, 125],
};
const SELECT_FG: RGB = [250, 250, 255];
const TITLE_FG: RGB = [235, 235, 240];
const TEXT_FG: RGB = [200, 200, 205];
const DIM: RGB = [120, 120, 130];
const CORK: RGB = [196, 146, 92];
const RULE: RGB = [150, 115, 80];

const CARD_W = 26; // including borders
const INNER = CARD_W - 4; // text width (border + space each side)
const SYN_ROWS = 3;

type Seg = { text: string; style?: Partial<OverlayOptions> };

interface View {
  board: Board;
  boardBuf: number;
  source: number;
  sourceName: string;
  sel: number;
  cols: number;
  grid: number[][]; // visual rows of card indices
  cardTop: number[]; // byte offset of each card's top border line
  cardRows: [number, number][][]; // byte range of each line of each card
  cardBottom: number[]; // byte offset of each card's bottom border line
  headerTop: number[]; // byte offset of the line above each card (its row's group rule or spacer)
}

let view: View | null = null;
const BOARD_MODE = "corkboard";
const BOARD_NAME = "*Corkboard*";

function card(c: Card, idx: number, maxWords: number, selected: boolean): Seg[][] {
  const col = STATUS_FG[c.status];
  const b = selected ? SELECT_FG : col;
  const bs: Partial<OverlayOptions> = { fg: b, bold: selected };
  const [tl, tr, bl, br, h, v] = selected ? ["┏", "┓", "┗", "┛", "━", "┃"] : ["╭", "╮", "╰", "╯", "─", "│"];
  const rows: Seg[][] = [];
  // ╭─ INT · NIGHT ──────●─╮ : the slug on the left, the status pin on the right
  const room = CARD_W - 8;
  const slug = c.slug ? " " + fit(c.slug, Math.min(width(c.slug), room)).trimEnd() + " " : "";
  rows.push([
    { text: tl + h, style: bs },
    { text: slug, style: { fg: DIM } },
    { text: h.repeat(CARD_W - 6 - width(slug)), style: bs },
    { text: c.status ? "●" : "○", style: { fg: col, bold: true } },
    { text: h + h + tr, style: bs },
  ]);
  const num = String(idx + 1) + " ";
  rows.push([
    { text: v + " ", style: bs },
    { text: num, style: { fg: DIM } },
    { text: fit(c.title, INNER - num.length), style: { fg: selected ? SELECT_FG : TITLE_FG, bold: true } },
    { text: " " + v, style: bs },
  ]);
  const own = c.synopsis !== "";
  const syn = wrap(own ? c.synopsis : c.firstLine, INNER, SYN_ROWS);
  if (syn.length === 0) syn.push(fit(editor.t("card.blank"), INNER));
  for (let i = 0; i < SYN_ROWS; i++) {
    const text = syn[i] ?? " ".repeat(INNER);
    rows.push([
      { text: v + " ", style: bs },
      { text, style: own ? { fg: TEXT_FG } : { fg: DIM, italic: true } },
      { text: " " + v, style: bs },
    ]);
  }
  const bars = maxWords > 0 ? Math.max(c.words > 0 ? 1 : 0, Math.round((c.words / maxWords) * 5)) : 0;
  const meter = "▰".repeat(bars) + "▱".repeat(5 - bars);
  const wc = " " + editor.t("card.words", { n: fmtNum(c.words) });
  const label = c.status ? editor.t("status." + c.status) : "";
  const pad = Math.max(1, INNER - meter.length - width(wc) - width(label));
  rows.push([
    { text: v + " ", style: bs },
    { text: meter, style: { fg: col } },
    { text: wc, style: { fg: DIM } },
    { text: " ".repeat(pad) },
    { text: label, style: { fg: col, italic: true } },
    { text: " " + v, style: bs },
  ]);
  rows.push([{ text: bl + h.repeat(CARD_W - 2) + br, style: bs }]);
  return rows;
}

function render(v: View, widthCols: number): TextPropertyEntry[] {
  const { board } = v;
  const cols = Math.max(1, Math.floor((widthCols - 2) / (CARD_W + 1)));
  v.cols = cols;
  v.grid = [];
  v.cardTop = [];
  v.cardRows = [];
  v.cardBottom = [];
  v.headerTop = [];
  const ruleW = Math.max(30, cols * (CARD_W + 1) - 1);
  const out: TextPropertyEntry[] = [];
  let bytes = 0;
  const emit = (segs: Seg[]) => {
    for (let i = 0; i < segs.length; i++) {
      const text = i === segs.length - 1 ? segs[i].text + "\n" : segs[i].text;
      out.push({ text, style: segs[i].style });
      bytes += utf8Len(text);
    }
    if (segs.length === 0) {
      out.push({ text: "\n" });
      bytes += 1;
    }
  };

  // Header
  const stats = editor.t("header.stats", {
    cards: fmtNum(board.cards.length),
    chapters: fmtNum(board.groups.filter((g) => g.title).length),
    words: fmtNum(board.words),
  });
  const title = " ▦ " + editor.t("header.title") + " · " + v.sourceName;
  emit([
    { text: title, style: { fg: CORK, bold: true } },
    { text: " ".repeat(Math.max(2, ruleW + 1 - width(title) - width(stats))) + stats, style: { fg: DIM } },
  ]);
  emit([{ text: " " + editor.t("header.keys"), style: { fg: DIM, italic: true } }]);

  if (board.cards.length === 0) {
    emit([]);
    emit([{ text: " " + editor.t("board.empty"), style: { fg: TEXT_FG } }]);
    emit([{ text: " " + editor.t(board.kind === "fountain" ? "board.empty_hint_fountain" : "board.empty_hint"), style: { fg: DIM, italic: true } }]);
    return out;
  }

  const maxWords = Math.max(...board.cards.map((c) => c.words));
  for (const g of board.groups) {
    if (g.cards.length === 0 && !g.title) continue;
    emit([]);
    const groupTop = bytes;
    const untitled = board.groups.length === 1 ? editor.t("board.all") : editor.t("board.loose");
    const label = " " + (g.title || untitled) + " ";
    const meta = " " + editor.t(g.cards.length === 1 ? "group.meta_one" : "group.meta", { n: String(g.cards.length), words: fmtNum(g.words) }) + " ";
    const fill = Math.max(2, ruleW - 3 - width(label) - width(meta));
    emit([
      { text: " ━━", style: { fg: RULE } },
      { text: label, style: { fg: CORK, bold: true } },
      { text: "━".repeat(fill), style: { fg: RULE } },
      { text: meta, style: { fg: DIM } },
    ]);
    if (g.cards.length === 0) {
      emit([{ text: "   " + editor.t("group.empty"), style: { fg: DIM, italic: true } }]);
      continue;
    }
    for (let r = 0; r < g.cards.length; r += cols) {
      const row = g.cards.slice(r, r + cols);
      v.grid.push(row);
      if (r > 0) emit([]);
      const rowTop = bytes;
      // Cards are drawn unselected; the selection is an overlay (see
      // highlight()), so moving between cards never redraws the board.
      const rendered = row.map((ci) => card(board.cards[ci], ci, maxWords, false));
      const height = rendered[0].length;
      for (let ln = 0; ln < height; ln++) {
        const segs: Seg[] = [{ text: " " }];
        let at = bytes + 1;
        rendered.forEach((rc, k) => {
          if (k > 0) {
            segs.push({ text: " " });
            at += 1;
          }
          segs.push(...rc[ln]);
          const len = utf8Len(rc[ln].map((s) => s.text).join(""));
          (v.cardRows[row[k]] ??= []).push([at, at + len]);
          if (ln === 0) v.cardTop[row[k]] = at;
          at += len;
        });
        if (ln === height - 1) for (const ci of row) v.cardBottom[ci] = bytes + 1;
        emit(segs);
      }
      for (const ci of row) v.headerTop[ci] = r === 0 ? groupTop : rowTop;
    }
  }
  emit([]);
  emit([{ text: " " + editor.t("footer.1"), style: { fg: DIM, italic: true } }]);
  emit([{ text: " " + editor.t("footer.2"), style: { fg: DIM, italic: true } }]);
  return out;
}

function boardWidth(): number {
  if (view) {
    for (const s of editor.listSplits()) {
      if ((s.bufferId as unknown as number) === view.boardBuf) {
        const w = s.viewport?.width ?? s.width;
        if (typeof w === "number" && w > 0) return w;
      }
    }
  }
  return editor.getViewport()?.width ?? editor.getScreenSize().width;
}

function paint(scrollHint: "up" | "down" | "none" = "none"): void {
  if (!view) return;
  if (!editor.getBufferInfo(view.boardBuf)) {
    view = null;
    return;
  }
  editor.setVirtualBufferContent(view.boardBuf, render(view, boardWidth()));
  highlight(scrollHint);
}

const NS_SEL = "corkboard-selection";

function highlight(scrollHint: "up" | "down" | "none" = "none"): void {
  if (!view) return;
  editor.clearNamespace(view.boardBuf, NS_SEL);
  if (view.board.cards.length === 0) return;
  const sel = view.sel;
  for (const [a, b] of view.cardRows[sel] ?? []) {
    editor.addOverlay(view.boardBuf, NS_SEL, a, b, { bg: "editor.selection_bg", bold: true });
  }
  if (scrollHint === "down") editor.setBufferCursor(view.boardBuf, view.cardBottom[sel] ?? 0);
  else if (scrollHint === "up") editor.setBufferCursor(view.boardBuf, view.headerTop[sel] ?? 0);
  else editor.setBufferCursor(view.boardBuf, view.cardTop[sel] ?? 0);
}

// ─── Opening and refreshing ─────────────────────────────────────────────────

async function readBoard(source: number): Promise<{ board: Board; text: string } | null> {
  const info = editor.getBufferInfo(source);
  if (!info) return null;
  const text = await editor.getBufferText(source);
  return { board: parse(text, isFountain(info.path ?? "")), text };
}

function describe(c: Card): string {
  return editor.t("status.card", {
    i: String(view ? view.sel + 1 : 1),
    n: String(view ? view.board.cards.length : 1),
    title: c.title,
    words: fmtNum(c.words),
  });
}

async function refresh(keepTitle = true): Promise<void> {
  if (!view) return;
  const prev = view.board.cards[view.sel];
  const res = await readBoard(view.source);
  if (!res || !view) return;
  view.board = res.board;
  if (keepTitle && prev) {
    const same = res.board.cards.findIndex((c) => c.title === prev.title && c.line === prev.line);
    const byTitle = res.board.cards.findIndex((c) => c.title === prev.title);
    if (same >= 0) view.sel = same;
    else if (byTitle >= 0) view.sel = byTitle;
  }
  view.sel = Math.max(0, Math.min(view.sel, res.board.cards.length - 1));
  paint();
}

registerHandler("corkboard_open", async () => {
  let source = editor.getActiveBufferId();
  if (view && source === view.boardBuf) {
    await refresh();
    editor.setStatus(editor.t("status.refreshed"));
    return;
  }
  const info = editor.getBufferInfo(source);
  if (!info) return;
  const res = await readBoard(source);
  if (!res) return;
  const name = info.path ? editor.pathBasename(info.path) : info.name || editor.t("header.untitled");

  // Start on the scene the cursor is in.
  const cursor = editor.getCursorPosition();
  const before = utf16At(res.text, cursor);
  let sel = 0;
  res.board.cards.forEach((c, i) => {
    if (c.start <= before) sel = i;
  });

  const widthCols = editor.getViewport()?.width ?? editor.getScreenSize().width;
  if (view && editor.getBufferInfo(view.boardBuf)) {
    view.board = res.board;
    view.source = source;
    view.sourceName = name;
    view.sel = sel;
    editor.showBuffer(view.boardBuf);
    paint();
  } else {
    view = {
      board: res.board,
      boardBuf: -1,
      source,
      sourceName: name,
      sel,
      cols: 1,
      grid: [],
      cardTop: [],
      cardRows: [],
      cardBottom: [],
      headerTop: [],
    };
    const entries = render(view, widthCols);
    const created = await editor.createVirtualBuffer({
      name: BOARD_NAME,
      mode: BOARD_MODE,
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      showCursors: false,
      highlightCurrentLine: false,
      entries,
    });
    view.boardBuf = created.bufferId;
    editor.setLineWrap(created.bufferId, null, false);
    paint();
  }
  if (res.board.cards.length === 0) editor.setStatus(editor.t("status.empty"));
  else editor.setStatus(describe(res.board.cards[view!.sel]));
});

/** Convert a UTF-8 byte offset to a UTF-16 index in `text`. */
function utf16At(text: string, byte: number): number {
  let b = 0;
  for (let i = 0; i < text.length; i++) {
    if (b >= byte) return i;
    const c = text.charCodeAt(i);
    if (c < 0x80) b += 1;
    else if (c < 0x800) b += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      b += 4;
      i++;
    } else b += 3;
  }
  return text.length;
}

function byteAt(text: string, idx: number): number {
  return utf8Len(text.slice(0, idx));
}

// ─── Navigation ─────────────────────────────────────────────────────────────

function select(i: number, hint: "up" | "down" | "none"): void {
  if (!view || view.board.cards.length === 0) return;
  view.sel = Math.max(0, Math.min(i, view.board.cards.length - 1));
  highlight(hint);
  editor.setStatus(describe(view.board.cards[view.sel]));
}

function gridPos(ci: number): [number, number] {
  if (!view) return [0, 0];
  for (let r = 0; r < view.grid.length; r++) {
    const c = view.grid[r].indexOf(ci);
    if (c >= 0) return [r, c];
  }
  return [0, 0];
}

registerHandler("corkboard_left", () => view && select(view.sel - 1, "up"));
registerHandler("corkboard_right", () => view && select(view.sel + 1, "down"));
registerHandler("corkboard_up", () => {
  if (!view) return;
  const [r, c] = gridPos(view.sel);
  if (r === 0) return;
  const row = view.grid[r - 1];
  select(row[Math.min(c, row.length - 1)], "up");
});
registerHandler("corkboard_down", () => {
  if (!view) return;
  const [r, c] = gridPos(view.sel);
  if (r >= view.grid.length - 1) return;
  const row = view.grid[r + 1];
  select(row[Math.min(c, row.length - 1)], "down");
});
registerHandler("corkboard_first", () => view && select(0, "up"));
registerHandler("corkboard_last", () => view && select(view.board.cards.length - 1, "down"));

registerHandler("corkboard_goto", async () => {
  if (!view || view.board.cards.length === 0) return;
  const c = view.board.cards[view.sel];
  const source = view.source;
  if (!editor.getBufferInfo(source)) {
    editor.setStatus(editor.t("status.source_gone"));
    return;
  }
  const text = await editor.getBufferText(source);
  editor.showBuffer(source);
  editor.setBufferCursor(source, byteAt(text, c.start));
  const split = editor.getActiveSplitId();
  editor.scrollToLineCenter(split, source, c.line);
  editor.setStatus(describe(c));
});

registerHandler("corkboard_close", () => {
  if (!view) return;
  const { boardBuf, source } = view;
  view = null;
  if (editor.getBufferInfo(source)) editor.showBuffer(source);
  editor.closeBuffer(boardBuf, true);
});

// ─── Moving cards (edits the manuscript) ────────────────────────────────────

function ensureBreak(s: string): string {
  if (s.endsWith("\n\n") || s === "") return s;
  return s.endsWith("\n") ? s + "\n" : s + "\n\n";
}

async function move(dir: -1 | 1): Promise<void> {
  if (!view || view.board.cards.length === 0) return;
  const source = view.source;
  const info = editor.getBufferInfo(source);
  if (!info) {
    editor.setStatus(editor.t("status.source_gone"));
    return;
  }
  const text = await editor.getBufferText(source);
  const board = parse(text, isFountain(info.path ?? ""));
  if (board.cards.length !== view.board.cards.length) {
    view.board = board;
    paint();
  }
  const i = view.sel;
  const c = board.cards[i];
  const g = board.groups[c.group];
  const pos = g.cards.indexOf(i);
  let from: number, to: number, replacement: string, newSel: number;
  const slice = (s: Span) => text.slice(s.start, s.end);

  if (dir === 1) {
    if (pos < g.cards.length - 1) {
      const n = board.cards[i + 1];
      from = c.start;
      to = n.end;
      const tail = text.slice(n.start, n.end);
      const atEof = n.end === text.length;
      replacement = ensureBreak(tail) + (atEof ? slice(c).replace(/\n+$/, "\n") : slice(c));
      if (atEof && !text.endsWith("\n")) replacement = replacement.replace(/\n$/, "");
      newSel = i + 1;
    } else {
      const ng = board.groups[c.group + 1];
      if (!ng) {
        editor.setStatus(editor.t("status.at_end"));
        return;
      }
      const at = ng.cards.length ? board.cards[ng.cards[0]].start : ng.end;
      from = c.start;
      to = at;
      const between = text.slice(c.end, at);
      const atEof = at === text.length;
      replacement = ensureBreak(between) + (atEof ? slice(c).replace(/\n+$/, "\n") : ensureBreak(slice(c)));
      newSel = i;
    }
  } else {
    if (pos > 0) {
      const p = board.cards[i - 1];
      from = p.start;
      to = c.end;
      const atEof = c.end === text.length;
      replacement = ensureBreak(slice(c)) + (atEof ? slice(p).replace(/\n+$/, "\n") : slice(p));
      if (atEof && !text.endsWith("\n")) replacement = replacement.replace(/\n$/, "");
      newSel = i - 1;
    } else {
      if (c.group === 0 || !g.title) {
        editor.setStatus(editor.t("status.at_start"));
        return;
      }
      // Becomes the last card of the previous chapter: it goes just before
      // this chapter's heading.
      from = g.start;
      to = c.end;
      const atEof = c.end === text.length;
      const head = text.slice(g.start, c.start);
      replacement = ensureBreak(slice(c)) + (atEof ? head.replace(/\n+$/, "\n") : head);
      newSel = i;
    }
  }

  const ok = await editor.replaceRange(source, byteAt(text, from), byteAt(text, to), replacement);
  if (!ok) {
    editor.setStatus(editor.t("status.readonly"));
    return;
  }
  if (!view) return;
  const res = await readBoard(source);
  if (!res || !view) return;
  view.board = res.board;
  view.sel = Math.max(0, Math.min(newSel, res.board.cards.length - 1));
  paint(dir === 1 ? "down" : "up");
  const moved = res.board.cards[view.sel];
  const grp = res.board.groups[moved.group];
  editor.setStatus(
    editor.t("status.moved", {
      title: moved.title,
      i: String(view.sel + 1),
      chapter: grp && grp.title ? grp.title : editor.t("board.loose"),
    }),
  );
}

registerHandler("corkboard_move_later", () => move(1));
registerHandler("corkboard_move_earlier", () => move(-1));

registerHandler("corkboard_status", async () => {
  if (!view || view.board.cards.length === 0) return;
  const source = view.source;
  const info = editor.getBufferInfo(source);
  if (!info) return;
  const text = await editor.getBufferText(source);
  const board = parse(text, isFountain(info.path ?? ""));
  const c = board.cards[view.sel];
  if (!c) return;
  const next = STATUSES[(STATUSES.indexOf(c.status) + 1) % STATUSES.length];
  const lineText = text.slice(c.headLine.start, c.headLine.end);
  // Status lives as a #tag at the end of the heading line.
  let updated = lineText.replace(/\s+#(idea|draft|revise|done)\b/gi, "").replace(/\s+$/, "");
  if (next) updated += " #" + next;
  const ok = await editor.replaceRange(source, byteAt(text, c.headLine.start), byteAt(text, c.headLine.end), updated);
  if (!ok) {
    editor.setStatus(editor.t("status.readonly"));
    return;
  }
  await refresh(false);
  editor.setStatus(editor.t("status.marked", { title: c.title, status: next ? editor.t("status." + next) : editor.t("status.none") }));
});

registerHandler("corkboard_refresh", async () => {
  await refresh();
  editor.setStatus(editor.t("status.refreshed"));
});

// ─── Live updates ───────────────────────────────────────────────────────────

let timer: number | null = null;
function schedule(bufferId: number): void {
  if (!view || bufferId !== view.source) return;
  if (timer === null) timer = editor.setTimeout(400, "corkboard_settle");
}
registerHandler("corkboard_settle", async () => {
  timer = null;
  await refresh();
});
editor.on("after_insert", (d) => schedule(d.buffer_id));
editor.on("after_delete", (d) => schedule(d.buffer_id));
editor.on("buffer_closed", (d) => {
  if (view && d.buffer_id === view.boardBuf) view = null;
});
editor.on("resize", () => {
  if (view && editor.getActiveBufferId() === view.boardBuf) paint();
});

// ─── Commands and keys ──────────────────────────────────────────────────────

editor.registerCommand("%cmd.open", "%cmd.open_desc", "corkboard_open", null);

editor.defineMode(
  BOARD_MODE,
  [
    ["Left", "corkboard_left"],
    ["Right", "corkboard_right"],
    ["Up", "corkboard_up"],
    ["Down", "corkboard_down"],
    ["h", "corkboard_left"],
    ["l", "corkboard_right"],
    ["k", "corkboard_up"],
    ["j", "corkboard_down"],
    ["Home", "corkboard_first"],
    ["End", "corkboard_last"],
    ["g", "corkboard_first"],
    ["G", "corkboard_last"],
    ["Return", "corkboard_goto"],
    ["<", "corkboard_move_earlier"],
    [">", "corkboard_move_later"],
    ["H", "corkboard_move_earlier"],
    ["L", "corkboard_move_later"],
    ["M-Left", "corkboard_move_earlier"],
    ["M-Right", "corkboard_move_later"],
    ["s", "corkboard_status"],
    ["r", "corkboard_refresh"],
    ["q", "corkboard_close"],
    ["Escape", "corkboard_close"],
  ],
  true,
  false,
  true,
);

editor.debug("Corkboard plugin loaded");
