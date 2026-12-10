/// <reference path="./lib/fresh.d.ts" />
/**
 * Context Basket
 *
 * An agent is only as good as what it reads. This plugin makes choosing that
 * context a deliberate, visible act: pin whole files or line ranges (each with
 * a note on *why* it matters), watch a live token budget, and copy the lot out
 * as one prompt bundle (Claude-style XML or Markdown) for any coding agent.
 *
 *   - Pins are anchored to their text, not just their line numbers: when an
 *     agent edits around a pinned range, the pin follows the code; when the
 *     code itself changes, the pin is flagged as changed.
 *   - Pinned ranges are marked in the gutter, on the scrollbar, with a header
 *     line above them, and pinned files get a dot in the file explorer.
 *   - The basket is saved per project (working directory) in plugin state.
 *
 * Nothing is generated: the bundle is exactly the text the human picked,
 * read from open buffers (unsaved edits included) or from disk.
 */
const editor = getEditor();

// ── Model ───────────────────────────────────────────────────────────────

interface BasketItem {
  id: string;
  /** Absolute path of the file. */
  path: string;
  kind: "file" | "range";
  /** 1-based inclusive line range (ranges only). */
  startLine: number;
  endLine: number;
  /** The pinned text, used to follow the range when lines shift. */
  anchor: string;
  /** Why this matters — written by the human, shipped to the agent. */
  note: string;
}

interface Basket {
  brief: string;
  budget: number;
  items: BasketItem[];
}

type ItemStatus = "ok" | "moved" | "changed" | "missing";

interface ResolvedItem {
  item: BasketItem;
  status: ItemStatus;
  /** Lines the range moved by when it was followed (status "moved"). */
  shift: number;
  /** The text that will go into the bundle. */
  text: string;
  tokens: number;
  lineCount: number;
}

const STATE_NS = "context-basket";
const DECOR_NS = "context-basket";
const DEFAULT_BUDGET = 32000;
const PANEL_ID = "context-basket";
const PANEL_MODE = "context-basket-panel";

const C_ACCENT: [number, number, number] = [255, 184, 77];
const C_OK: [number, number, number] = [120, 210, 140];
const C_MOVED: [number, number, number] = [110, 180, 255];
const C_WARN: [number, number, number] = [255, 196, 70];
const C_BAD: [number, number, number] = [255, 105, 105];
const C_DIM: [number, number, number] = [130, 135, 150];
const C_NOTE: [number, number, number] = [200, 190, 255];
const C_TRACK: [number, number, number] = [70, 74, 88];

let basket: Basket = { brief: "", budget: DEFAULT_BUDGET, items: [] };
let panelBufferId: number | null = null;
let panelSplitId: number | null = null;
let lastResolved: ResolvedItem[] = [];
/** How far each pin has followed its code this session (item id → lines). */
const followed = new Map<string, number>();
/** Buffers we drew decorations into, so a removed pin can be cleared. */
const decoratedBuffers = new Set<number>();

// ── Small helpers ───────────────────────────────────────────────────────

function hashString(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}

function stateKey(): string {
  return "p" + hashString(editor.getCwd());
}

function load(): void {
  const raw = editor.stateGet(STATE_NS, stateKey());
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<Basket>;
    basket = {
      brief: typeof parsed.brief === "string" ? parsed.brief : "",
      budget: typeof parsed.budget === "number" && parsed.budget > 0 ? parsed.budget : DEFAULT_BUDGET,
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch (_e) {
    editor.warn("context-basket: ignoring unreadable saved basket");
  }
}

function save(): void {
  editor.stateSet(STATE_NS, stateKey(), JSON.stringify(basket));
}

/** Rough, model-agnostic token estimate (~4 characters per token). */
function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return Math.round(n / 1000) + "k";
}

function relPath(path: string): string {
  const cwd = editor.getCwd().replace(/\/+$/, "");
  if (path.startsWith(cwd + "/")) return path.slice(cwd.length + 1);
  return path;
}

function absPath(path: string): string {
  return editor.pathIsAbsolute(path) ? path : editor.pathJoin(editor.getCwd(), path);
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function newId(): string {
  return Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
}

/** Current text of a file: the open buffer if there is one, else disk. */
async function currentText(path: string): Promise<string | null> {
  const bufferId = editor.findBufferByPath(path);
  if (bufferId > 0) {
    try {
      return await editor.getBufferText(bufferId);
    } catch (_e) {
      // fall through to disk
    }
  }
  if (!editor.fileExists(path)) return null;
  return editor.readFile(path);
}

/** Bar made of eighth-blocks, `width` cells wide, filled to `frac`. */
function eighthBar(frac: number, width: number): string {
  const f = Math.max(0, Math.min(1, frac));
  const eighths = Math.round(f * width * 8);
  const full = Math.floor(eighths / 8);
  const rest = eighths % 8;
  const parts = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
  let s = "█".repeat(full);
  if (full < width) s += parts[rest];
  return s;
}

function padEnd(s: string, n: number): string {
  const w = editor.stringWidth(s);
  return w >= n ? s : s + " ".repeat(n - w);
}

function padStart(s: string, n: number): string {
  const w = editor.stringWidth(s);
  return w >= n ? s : " ".repeat(n - w) + s;
}

function truncate(s: string, n: number): string {
  if (editor.stringWidth(s) <= n) return s;
  // keep the tail of paths: the file name matters most
  let out = s;
  while (out.length > 1 && editor.stringWidth("…" + out) > n) out = out.slice(1);
  return "…" + out;
}

/** Cut prose at the end, keeping its beginning. */
function clip(s: string, n: number): string {
  if (editor.stringWidth(s) <= n) return s;
  let out = s;
  while (out.length > 1 && editor.stringWidth(out + "…") > n) out = out.slice(0, -1);
  return out.trimEnd() + "…";
}

// ── Resolving pins against the current text ─────────────────────────────

async function resolveItem(item: BasketItem): Promise<ResolvedItem> {
  const text = await currentText(item.path);
  if (text === null) {
    return { item, status: "missing", shift: 0, text: "", tokens: 0, lineCount: 0 };
  }
  if (item.kind === "file") {
    return {
      item,
      status: "ok",
      shift: 0,
      text,
      tokens: estimateTokens(text),
      lineCount: splitLines(text).length,
    };
  }
  const lines = splitLines(text);
  const span = item.endLine - item.startLine + 1;
  const here = lines.slice(item.startLine - 1, item.endLine).join("\n");
  let status: ItemStatus = "ok";
  let shift = 0;
  if (here !== item.anchor && item.anchor.length > 0) {
    // Follow the pinned text if it still exists somewhere in the file:
    // take the occurrence nearest to where it used to be.
    const anchorLines = item.anchor.split("\n");
    let best = -1;
    for (let i = 0; i + anchorLines.length <= lines.length; i++) {
      if (lines[i] !== anchorLines[0]) continue;
      let match = true;
      for (let j = 1; j < anchorLines.length; j++) {
        if (lines[i + j] !== anchorLines[j]) { match = false; break; }
      }
      if (match && (best < 0 || Math.abs(i + 1 - item.startLine) < Math.abs(best + 1 - item.startLine))) {
        best = i;
      }
    }
    if (best >= 0) {
      shift = best + 1 - item.startLine;
      item.startLine = best + 1;
      item.endLine = best + anchorLines.length;
      status = "moved";
      followed.set(item.id, (followed.get(item.id) ?? 0) + shift);
      save();
    } else {
      status = "changed";
    }
  }
  const start = Math.min(item.startLine, Math.max(1, lines.length));
  const end = Math.min(Math.max(start, start + span - 1), lines.length);
  const slice = lines.slice(start - 1, end).join("\n");
  return {
    item,
    status,
    shift,
    text: slice,
    tokens: estimateTokens(slice),
    lineCount: end - start + 1,
  };
}

async function resolveAll(): Promise<ResolvedItem[]> {
  const out: ResolvedItem[] = [];
  for (const item of basket.items) out.push(await resolveItem(item));
  lastResolved = out;
  return out;
}

// ── Bundle formats ──────────────────────────────────────────────────────

function xmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/\n/g, " ");
}

function rangeLabel(r: ResolvedItem): string {
  if (r.item.kind === "file") return "";
  const end = r.item.startLine + r.lineCount - 1;
  return `${r.item.startLine}-${end}`;
}

function buildXml(resolved: ResolvedItem[]): string {
  const parts: string[] = [];
  const total = resolved.reduce((a, r) => a + r.tokens, 0);
  parts.push(`<context_bundle items="${resolved.length}" approx_tokens="${total}">`);
  if (basket.brief.trim()) parts.push(`<brief>\n${basket.brief.trim()}\n</brief>`);
  resolved.forEach((r, i) => {
    if (r.status === "missing") return;
    let attrs = `index="${i + 1}" source="${xmlAttr(relPath(r.item.path))}"`;
    if (r.item.kind === "range") attrs += ` lines="${rangeLabel(r)}"`;
    if (r.item.note.trim()) attrs += ` why="${xmlAttr(r.item.note.trim())}"`;
    parts.push(`<document ${attrs}>\n${r.text.replace(/\n$/, "")}\n</document>`);
  });
  parts.push("</context_bundle>");
  return parts.join("\n") + "\n";
}

function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

function buildMarkdown(resolved: ResolvedItem[]): string {
  const parts: string[] = [];
  const total = resolved.reduce((a, r) => a + r.tokens, 0);
  parts.push(`# Context (${resolved.length} items, ~${fmtTokens(total)} tokens)\n`);
  if (basket.brief.trim()) parts.push(`## Brief\n\n${basket.brief.trim()}\n`);
  resolved.forEach((r, i) => {
    if (r.status === "missing") return;
    const where = r.item.kind === "range" ? ` (lines ${rangeLabel(r)})` : "";
    const lang = editor.pathExtname(r.item.path).replace(/^\./, "");
    const fence = fenceFor(r.text);
    let block = `## ${i + 1}. \`${relPath(r.item.path)}\`${where}\n\n`;
    if (r.item.note.trim()) block += `> Why: ${r.item.note.trim()}\n\n`;
    block += `${fence}${lang}\n${r.text.replace(/\n$/, "")}\n${fence}\n`;
    parts.push(block);
  });
  return parts.join("\n");
}

// ── Decorations in source buffers ───────────────────────────────────────

function clearDecorations(bufferId: number): void {
  editor.clearLineIndicators(bufferId, DECOR_NS);
  editor.clearScrollbarMarkers(bufferId, DECOR_NS);
  editor.clearVirtualTextNamespace(bufferId, DECOR_NS);
}

async function decorateBuffer(bufferId: number): Promise<void> {
  const path = editor.getBufferPath(bufferId);
  if (!path) return;
  clearDecorations(bufferId);
  const pins = basket.items.filter((it) => it.path === path);
  if (pins.length === 0) {
    decoratedBuffers.delete(bufferId);
    return;
  }
  decoratedBuffers.add(bufferId);
  let text: string;
  try {
    text = await editor.getBufferText(bufferId);
  } catch (_e) {
    return;
  }
  const lines = splitLines(text);
  // byte offset of each line start
  const starts: number[] = [];
  let off = 0;
  for (const l of lines) {
    starts.push(off);
    off += editor.utf8ByteLength(l) + 1;
  }
  const markers: ScrollbarMarker[] = [];
  for (const item of pins) {
    const index = basket.items.indexOf(item) + 1;
    if (item.kind === "file") {
      if (starts.length > 0) {
        editor.addVirtualLine(
          bufferId, 0,
          `  ▤ whole file in context basket #${index}` + (item.note ? ` — ${item.note}` : ""),
          { fg: C_ACCENT, gutterGlyph: "▤", gutterColor: C_ACCENT },
          true, DECOR_NS, 0,
        );
      }
      continue;
    }
    const s = Math.max(1, Math.min(item.startLine, lines.length));
    const e = Math.max(s, Math.min(item.endLine, lines.length));
    const rows: number[] = [];
    for (let l = s; l <= e; l++) rows.push(l - 1);
    editor.setLineIndicators(bufferId, rows, DECOR_NS, "▍", C_ACCENT[0], C_ACCENT[1], C_ACCENT[2], 50);
    markers.push({ line: s - 1, endLine: e - 1, color: C_ACCENT } as ScrollbarMarker);
    const header = `  ▤ context basket #${index} · L${s}–${e}` + (item.note ? ` — ${item.note}` : "");
    editor.addVirtualLine(
      bufferId, starts[s - 1] ?? 0, header,
      { fg: C_ACCENT, gutterGlyph: "▤", gutterColor: C_ACCENT },
      true, DECOR_NS, 0,
    );
  }
  if (markers.length > 0) editor.setScrollbarMarkers(bufferId, DECOR_NS, markers);
}

async function decorateAll(): Promise<void> {
  const seen = new Set<number>();
  for (const b of editor.listBuffers()) {
    if (!b.path) continue;
    seen.add(b.id);
    if (basket.items.some((it) => it.path === b.path) || decoratedBuffers.has(b.id)) {
      await decorateBuffer(b.id);
    }
  }
  for (const id of Array.from(decoratedBuffers)) if (!seen.has(id)) decoratedBuffers.delete(id);
  const files = new Map<string, boolean>();
  for (const it of basket.items) files.set(it.path, (files.get(it.path) ?? false) || it.kind === "file");
  const decorations: Record<string, unknown>[] = [];
  files.forEach((whole, path) => {
    decorations.push({ path, symbol: whole ? "◆" : "◇", color: C_ACCENT, priority: 5 });
  });
  editor.setFileExplorerDecorations(DECOR_NS, decorations);
}

// ── Panel ───────────────────────────────────────────────────────────────

const STATUS_GLYPH: Record<ItemStatus, string> = { ok: "●", moved: "↕", changed: "~", missing: "✗" };
const STATUS_COLOR: Record<ItemStatus, [number, number, number]> = {
  ok: C_OK, moved: C_MOVED, changed: C_WARN, missing: C_BAD,
};

const PANEL_RATIO = 0.5;

/** Columns available in the panel: its split's width once it exists. */
function panelWidth(): number {
  let w = Math.floor(editor.getScreenSize().width * (1 - PANEL_RATIO));
  if (panelSplitId !== null) {
    const split = editor.listSplits().find((s) => s.splitId === panelSplitId);
    if (split && split.width > 0) w = split.width;
  }
  return Math.max(40, Math.min(w - 3, 80));
}

function buildPanelEntries(resolved: ResolvedItem[]): TextPropertyEntry[] {
  const W = panelWidth();
  const entries: TextPropertyEntry[] = [];
  const total = resolved.reduce((a, r) => a + r.tokens, 0);
  const frac = total / basket.budget;
  const gaugeColor = frac > 1 ? C_BAD : frac > 0.75 ? C_WARN : C_OK;

  const title = editor.t("panel.title");
  const count = editor.t(resolved.length === 1 ? "panel.items_one" : "panel.items_many", { count: String(resolved.length) });
  const gap = Math.max(1, W - 3 - editor.stringWidth(title) - editor.stringWidth(count));
  entries.push({
    text: "",
    segments: [
      { text: " ▤ ", style: { fg: C_ACCENT, bold: true } },
      { text: title, style: { fg: C_ACCENT, bold: true } },
      { text: " ".repeat(gap) },
      { text: count, style: { fg: C_DIM } },
      { text: "\n" },
    ],
  });

  const gaugeW = Math.max(10, W - 28);
  const filled = eighthBar(Math.min(frac, 1), gaugeW);
  const pct = frac > 9.99 ? ">999" : String(Math.round(frac * 100));
  entries.push({
    text: "",
    segments: [
      { text: " " },
      { text: filled, style: { fg: gaugeColor } },
      { text: "░".repeat(Math.max(0, gaugeW - editor.stringWidth(filled))), style: { fg: C_TRACK } },
      { text: `  ${fmtTokens(total)} / ${fmtTokens(basket.budget)}`, style: { fg: gaugeColor, bold: true } },
      { text: ` ${editor.t("panel.tokens")} `, style: { fg: C_DIM } },
      { text: `${pct}%`, style: { fg: gaugeColor } },
    ],
  });
  entries.push({ text: "\n" });
  if (frac > 1) {
    entries.push({ text: " " + editor.t("panel.over_budget", { over: fmtTokens(total - basket.budget) }) + "\n", style: { fg: C_BAD } });
  }

  const brief = basket.brief.trim();
  entries.push({
    text: "",
    segments: brief
      ? [{ text: " " + editor.t("panel.brief") + " ", style: { fg: C_DIM } }, { text: clip(brief.replace(/\n/g, " "), W - 3 - editor.stringWidth(editor.t("panel.brief"))), style: { fg: C_NOTE, italic: true } }]
      : [{ text: " " + editor.t("panel.no_brief"), style: { fg: C_DIM, italic: true } }],
    properties: { action: "brief" },
  });
  entries.push({ text: "\n" });
  entries.push({ text: " " + "─".repeat(W - 2) + "\n", style: { fg: C_TRACK } });

  if (resolved.length === 0) {
    entries.push({ text: "\n" });
    entries.push({ text: " " + editor.t("panel.empty1") + "\n", style: { fg: C_DIM } });
    entries.push({ text: " " + clip(editor.t("panel.empty2"), W - 2) + "\n", style: { fg: C_DIM } });
    entries.push({ text: "\n" });
  }

  const maxTokens = resolved.reduce((a, r) => Math.max(a, r.tokens), 1);
  const nameW = Math.max(14, W - 32);
  resolved.forEach((r, i) => {
    const props = { item: r.item.id, path: r.item.path, line: r.item.kind === "range" ? r.item.startLine : 1 };
    const where = r.status === "missing"
      ? editor.t("panel.missing")
      : r.item.kind === "file"
        ? editor.t("panel.whole_file", { lines: String(r.lineCount) })
        : `L${r.item.startLine}–${r.item.startLine + r.lineCount - 1}`;
    const share = r.tokens / maxTokens;
    const moved = followed.get(r.item.id) ?? 0;
    const shown: ItemStatus = r.status === "ok" && moved !== 0 ? "moved" : r.status;
    entries.push({
      text: "",
      segments: [
        { text: padStart(String(i + 1), 3) + " ", style: { fg: C_DIM } },
        { text: STATUS_GLYPH[shown] + " ", style: { fg: STATUS_COLOR[shown], bold: true } },
        { text: padEnd(truncate(relPath(r.item.path), nameW), nameW), style: { fg: r.status === "missing" ? C_BAD : null, bold: true } },
        { text: " " + padEnd(where, 10), style: { fg: C_DIM } },
        { text: padStart(fmtTokens(r.tokens), 6) + " ", style: { fg: null } },
        { text: padEnd(eighthBar(share, 6), 6), style: { fg: C_ACCENT } },
      ],
      properties: props,
    });
    entries.push({ text: "\n", properties: props });
    if (r.item.note.trim()) {
      entries.push({
        text: "",
        segments: [
          { text: "      " + editor.t("panel.why") + " ", style: { fg: C_DIM } },
          { text: clip(r.item.note.trim(), W - 8 - editor.stringWidth(editor.t("panel.why"))), style: { fg: C_NOTE, italic: true } },
          { text: "\n" },
        ],
        properties: props,
      });
    }
    let flag: StyledSegment | null = null;
    if (r.status === "changed") {
      flag = { text: "      " + clip(editor.t("panel.changed"), W - 7), style: { fg: C_WARN } };
    } else if (shown === "moved") {
      const signed = (moved > 0 ? "+" : "") + moved;
      flag = { text: "      " + clip(editor.t("panel.followed", { shift: signed }), W - 7), style: { fg: C_MOVED } };
    } else if (r.status === "missing") {
      flag = { text: "      " + clip(editor.t("panel.gone"), W - 7), style: { fg: C_BAD } };
    }
    if (flag) entries.push({ text: "", segments: [flag, { text: "\n" }], properties: props });
  });

  entries.push({ text: " " + "─".repeat(W - 2) + "\n", style: { fg: C_TRACK } });
  const keys: Array<[string, string]> = [
    ["Enter", editor.t("keys.open")], ["d", editor.t("keys.drop")], ["n", editor.t("keys.note")],
    ["K/J", editor.t("keys.move")], ["r", editor.t("keys.repin")], ["b", editor.t("keys.brief")],
    ["c", editor.t("keys.copy_xml")], ["m", editor.t("keys.copy_md")], ["e", editor.t("keys.export")],
    ["B", editor.t("keys.budget")], ["q", editor.t("keys.close")],
  ];
  // Lay the key hints out in as many rows as the panel width needs.
  let segs: StyledSegment[] = [{ text: " " }];
  let used = 1;
  const flush = () => {
    segs.push({ text: "\n" });
    entries.push({ text: "", segments: segs });
    segs = [{ text: " " }];
    used = 1;
  };
  for (const [k, label] of keys) {
    const w = editor.stringWidth(k) + 1 + editor.stringWidth(label);
    const sep = used > 1 ? 3 : 0;
    if (used > 1 && used + sep + w > W) flush();
    if (used > 1) segs.push({ text: " · ", style: { fg: C_TRACK } });
    segs.push({ text: k, style: { fg: C_ACCENT, bold: true } });
    segs.push({ text: " " + label, style: { fg: C_DIM } });
    used += (used > 1 ? 3 : 0) + w;
  }
  if (used > 1) flush();
  return entries;
}

function panelIsOpen(): boolean {
  if (panelBufferId === null) return false;
  return editor.getBufferInfo(panelBufferId) !== null;
}

async function refreshPanel(): Promise<void> {
  const resolved = await resolveAll();
  if (panelIsOpen() && panelBufferId !== null) {
    editor.setVirtualBufferContent(panelBufferId, buildPanelEntries(resolved));
  }
  await decorateAll();
}

async function refresh(): Promise<void> {
  try {
    await refreshPanel();
  } catch (e) {
    editor.error("context-basket: refresh failed: " + String(e));
  }
}

async function openPanel(): Promise<void> {
  const resolved = await resolveAll();
  const entries = buildPanelEntries(resolved);
  if (panelIsOpen() && panelBufferId !== null) {
    editor.setVirtualBufferContent(panelBufferId, entries);
    if (panelSplitId !== null) editor.focusSplit(panelSplitId);
  } else {
    const res = await editor.createVirtualBufferInSplit({
      name: "*Context Basket*",
      mode: PANEL_MODE,
      readOnly: true,
      entries,
      ratio: PANEL_RATIO,
      direction: "vertical",
      panelId: PANEL_ID,
      showLineNumbers: false,
      showCursors: true,
      editingDisabled: true,
      lineWrap: false,
    });
    panelBufferId = res.bufferId;
    panelSplitId = res.splitId ?? null;
  }
  await decorateAll();
}

// ── Item helpers for panel actions ──────────────────────────────────────

function itemAtCursor(): BasketItem | null {
  if (panelBufferId === null) return null;
  const props = editor.getTextPropertiesAtCursor(panelBufferId);
  for (const p of props) {
    const id = p.item;
    if (typeof id === "string") {
      const found = basket.items.find((it) => it.id === id);
      if (found) return found;
    }
  }
  return null;
}

function panelHasFocus(): boolean {
  return panelBufferId !== null && editor.getActiveBufferId() === panelBufferId;
}

/** Put the panel cursor back on an item's row after a re-render. */
async function focusItemRow(id: string): Promise<void> {
  if (panelBufferId === null) return;
  const text = await editor.getBufferText(panelBufferId);
  const idx = basket.items.findIndex((it) => it.id === id);
  if (idx < 0) return;
  const label = padStart(String(idx + 1), 3) + " ";
  const lines = text.split("\n");
  let off = 0;
  for (const line of lines) {
    if (line.startsWith(label) && /^ *\d+ [●↕~✗] /.test(line)) {
      editor.setBufferCursor(panelBufferId, off);
      return;
    }
    off += editor.utf8ByteLength(line) + 1;
  }
}

/** Open a file in a pane other than the basket panel, so the panel stays. */
function openBesidePanel(path: string, line: number): void {
  const other = panelIsOpen()
    ? editor.listSplits().find((s) => s.splitId !== panelSplitId)
    : undefined;
  if (other) {
    const splitId = other.splitId;
    editor.openFileInSplit(splitId, path, line, 1);
    editor.focusSplit(splitId);
    // Show the pin with some context above it, not on the bottom row.
    editor.delay(30).then(() => {
      const bufferId = editor.findBufferByPath(path);
      if (bufferId > 0) editor.scrollToLineCenter(splitId, bufferId, Math.max(0, line - 1));
    });
  } else {
    editor.openFile(path, line, 1);
  }
}

// ── Commands ────────────────────────────────────────────────────────────

function activeFileBuffer(): { id: number; path: string } | null {
  const id = editor.getActiveBufferId();
  if (id === panelBufferId) return null;
  const path = editor.getBufferPath(id);
  if (!path) return null;
  return { id, path };
}

async function askNote(where: string): Promise<string | null> {
  return editor.prompt(editor.t("prompt.note", { where }), "");
}

async function addFile(): Promise<void> {
  const buf = activeFileBuffer();
  if (!buf) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  await addFilePath(buf.path);
}

async function addFilePath(path: string): Promise<void> {
  if (basket.items.some((it) => it.path === path && it.kind === "file")) {
    editor.setStatus(editor.t("status.already", { what: relPath(path) }));
    return;
  }
  const note = await askNote(relPath(path));
  if (note === null) {
    editor.setStatus(editor.t("status.cancelled"));
    return;
  }
  basket.items.push({ id: newId(), path, kind: "file", startLine: 1, endLine: 1, anchor: "", note: note.trim() });
  save();
  await refresh();
  reportAdded(relPath(path));
}

function reportAdded(what: string): void {
  const total = lastResolved.reduce((a, r) => a + r.tokens, 0);
  editor.setStatus(editor.t("status.added", {
    what,
    total: fmtTokens(total),
    budget: fmtTokens(basket.budget),
  }));
}

async function addSelection(): Promise<void> {
  const buf = activeFileBuffer();
  if (!buf) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  const cursor = editor.getPrimaryCursor();
  const sel = cursor && cursor.selection;
  if (!sel || sel.start === sel.end) {
    await addFile();
    return;
  }
  const a = Math.min(sel.start, sel.end);
  let b = Math.max(sel.start, sel.end);
  const before = await editor.getBufferText(buf.id, 0, a);
  const selected = await editor.getBufferText(buf.id, a, b);
  // A selection that ends at the start of a line does not include that line.
  if (selected.endsWith("\n") && selected.length > 1) b -= 1;
  const startLine = before.split("\n").length;
  const selectedTrimmed = selected.endsWith("\n") && selected.length > 1 ? selected.slice(0, -1) : selected;
  const endLine = startLine + selectedTrimmed.split("\n").length - 1;
  const full = splitLines(await editor.getBufferText(buf.id));
  const anchor = full.slice(startLine - 1, endLine).join("\n");
  const where = `${relPath(buf.path)}:${startLine}-${endLine}`;
  const note = await askNote(where);
  if (note === null) {
    editor.setStatus(editor.t("status.cancelled"));
    return;
  }
  basket.items.push({ id: newId(), path: buf.path, kind: "range", startLine, endLine, anchor, note: note.trim() });
  save();
  await refresh();
  reportAdded(where);
}

async function copyBundle(format: "xml" | "md"): Promise<void> {
  const resolved = await resolveAll();
  if (resolved.length === 0) {
    editor.setStatus(editor.t("status.empty"));
    return;
  }
  const text = format === "xml" ? buildXml(resolved) : buildMarkdown(resolved);
  editor.setClipboard(text);
  const missing = resolved.filter((r) => r.status === "missing").length;
  editor.setStatus(editor.t(missing ? "status.copied_missing" : "status.copied", {
    count: String(resolved.length - missing),
    tokens: fmtTokens(estimateTokens(text)),
    format: format === "xml" ? "XML" : "Markdown",
    missing: String(missing),
  }));
}

async function exportBundle(): Promise<void> {
  const resolved = await resolveAll();
  if (resolved.length === 0) {
    editor.setStatus(editor.t("status.empty"));
    return;
  }
  const suggested = editor.pathJoin(editor.getCwd(), "context-bundle.md");
  const target = await editor.prompt(editor.t("prompt.export"), suggested);
  if (!target) {
    editor.setStatus(editor.t("status.cancelled"));
    return;
  }
  const path = absPath(target.trim());
  const text = path.endsWith(".xml") ? buildXml(resolved) : buildMarkdown(resolved);
  if (!editor.writeFile(path, text)) {
    editor.setStatus(editor.t("status.write_failed", { path }));
    return;
  }
  openBesidePanel(path, 1);
  editor.setStatus(editor.t("status.exported", { path: relPath(path), tokens: fmtTokens(estimateTokens(text)) }));
}

async function setBrief(): Promise<void> {
  const value = await editor.prompt(editor.t("prompt.brief"), basket.brief);
  if (value === null) return;
  basket.brief = value.trim();
  save();
  await refresh();
  editor.setStatus(editor.t(basket.brief ? "status.brief_set" : "status.brief_cleared"));
}

async function setBudget(): Promise<void> {
  const value = await editor.prompt(editor.t("prompt.budget"), String(basket.budget));
  if (value === null) return;
  const m = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(k|m)?$/);
  if (!m) {
    editor.setStatus(editor.t("status.bad_budget", { value }));
    return;
  }
  let n = parseFloat(m[1]);
  if (m[2] === "k") n *= 1000;
  if (m[2] === "m") n *= 1000000;
  basket.budget = Math.max(1, Math.round(n));
  save();
  await refresh();
  editor.setStatus(editor.t("status.budget_set", { budget: fmtTokens(basket.budget) }));
}

async function clearBasket(): Promise<void> {
  const n = basket.items.length;
  basket.items = [];
  save();
  await refresh();
  editor.setStatus(editor.t("status.cleared", { count: String(n) }));
}

async function removePinHere(): Promise<void> {
  const buf = activeFileBuffer();
  if (!buf) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  const line = (editor.getCursorLine() ?? 0) + 1;
  const idx = basket.items.findIndex((it) =>
    it.path === buf.path && (it.kind === "file" || (line >= it.startLine && line <= it.endLine)));
  if (idx < 0) {
    editor.setStatus(editor.t("status.no_pin_here"));
    return;
  }
  const [gone] = basket.items.splice(idx, 1);
  save();
  await refresh();
  editor.setStatus(editor.t("status.dropped", { what: relPath(gone.path) }));
}

// Panel actions

async function panelOpenItem(): Promise<void> {
  const props = panelBufferId !== null ? editor.getTextPropertiesAtCursor(panelBufferId) : [];
  if (props.some((p) => p.action === "brief")) {
    await setBrief();
    return;
  }
  const item = itemAtCursor();
  if (!item) return;
  if (!editor.fileExists(item.path) && editor.findBufferByPath(item.path) <= 0) {
    editor.setStatus(editor.t("status.missing", { path: relPath(item.path) }));
    return;
  }
  openBesidePanel(item.path, item.kind === "range" ? item.startLine : 1);
}

async function panelDrop(): Promise<void> {
  const item = itemAtCursor();
  if (!item) return;
  const idx = basket.items.indexOf(item);
  basket.items.splice(idx, 1);
  save();
  await refresh();
  const next = basket.items[Math.min(idx, basket.items.length - 1)];
  if (next) await focusItemRow(next.id);
  editor.setStatus(editor.t("status.dropped", { what: relPath(item.path) }));
}

async function panelNote(): Promise<void> {
  const item = itemAtCursor();
  if (!item) return;
  const value = await editor.prompt(editor.t("prompt.note", { where: relPath(item.path) }), item.note);
  if (value === null) return;
  item.note = value.trim();
  save();
  await refresh();
  await focusItemRow(item.id);
}

async function panelMove(delta: number): Promise<void> {
  const item = itemAtCursor();
  if (!item) return;
  const idx = basket.items.indexOf(item);
  const to = idx + delta;
  if (to < 0 || to >= basket.items.length) return;
  basket.items.splice(idx, 1);
  basket.items.splice(to, 0, item);
  save();
  await refresh();
  await focusItemRow(item.id);
}

async function panelRepin(): Promise<void> {
  const item = itemAtCursor();
  if (!item || item.kind !== "range") return;
  const text = await currentText(item.path);
  if (text === null) return;
  const lines = splitLines(text);
  const end = Math.min(item.endLine, lines.length);
  item.anchor = lines.slice(item.startLine - 1, end).join("\n");
  item.endLine = end;
  followed.delete(item.id);
  save();
  await refresh();
  await focusItemRow(item.id);
  editor.setStatus(editor.t("status.repinned", { what: `${relPath(item.path)}:${item.startLine}-${item.endLine}` }));
}

function panelClose(): void {
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId);
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  panelBufferId = null;
  panelSplitId = null;
}

async function togglePanel(): Promise<void> {
  if (panelIsOpen()) panelClose();
  else await openPanel();
}

// ── Wiring ──────────────────────────────────────────────────────────────

function safe<A extends unknown[]>(fn: (...args: A) => Promise<void> | void): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (e) {
      editor.error("context-basket: " + String(e));
      editor.setStatus(editor.t("status.error", { error: String(e) }));
    }
  };
}

registerHandler("context_basket_add", safe(addSelection));
registerHandler("context_basket_add_file", safe(addFile));
registerHandler("context_basket_show", safe(openPanel));
registerHandler("context_basket_toggle", safe(togglePanel));
registerHandler("context_basket_copy_xml", safe(() => copyBundle("xml")));
registerHandler("context_basket_copy_md", safe(() => copyBundle("md")));
registerHandler("context_basket_export", safe(exportBundle));
registerHandler("context_basket_brief", safe(setBrief));
registerHandler("context_basket_budget", safe(setBudget));
registerHandler("context_basket_clear", safe(clearBasket));
registerHandler("context_basket_remove_here", safe(removePinHere));

registerHandler("context_basket_explorer_add", safe(async (target: FileExplorerMenuTarget | TabMenuTarget) => {
  const path = target && target.path ? target.path.value : null;
  if (!path) {
    editor.setStatus(editor.t("status.no_file"));
    return;
  }
  await addFilePath(path);
}));
registerHandler("context_basket_panel_open", safe(panelOpenItem));
registerHandler("context_basket_panel_drop", safe(panelDrop));
registerHandler("context_basket_panel_note", safe(panelNote));
registerHandler("context_basket_panel_up", safe(() => panelMove(-1)));
registerHandler("context_basket_panel_down", safe(() => panelMove(1)));
registerHandler("context_basket_panel_repin", safe(panelRepin));
registerHandler("context_basket_panel_close", safe(panelClose));
registerHandler("context_basket_panel_refresh", safe(refresh));

editor.defineMode(PANEL_MODE, [
  ["Return", "context_basket_panel_open"],
  ["d", "context_basket_panel_drop"],
  ["Delete", "context_basket_panel_drop"],
  ["n", "context_basket_panel_note"],
  ["K", "context_basket_panel_up"],
  ["J", "context_basket_panel_down"],
  ["r", "context_basket_panel_repin"],
  ["g", "context_basket_panel_refresh"],
  ["b", "context_basket_brief"],
  ["B", "context_basket_budget"],
  ["c", "context_basket_copy_xml"],
  ["m", "context_basket_copy_md"],
  ["e", "context_basket_export"],
  ["q", "context_basket_panel_close"],
  ["Escape", "context_basket_panel_close"],
], true);

editor.registerCommand("%cmd.add", "%cmd.add_desc", "context_basket_add");
editor.registerCommand("%cmd.add_file", "%cmd.add_file_desc", "context_basket_add_file");
editor.registerCommand("%cmd.show", "%cmd.show_desc", "context_basket_toggle");
editor.registerCommand("%cmd.copy_xml", "%cmd.copy_xml_desc", "context_basket_copy_xml");
editor.registerCommand("%cmd.copy_md", "%cmd.copy_md_desc", "context_basket_copy_md");
editor.registerCommand("%cmd.export", "%cmd.export_desc", "context_basket_export");
editor.registerCommand("%cmd.brief", "%cmd.brief_desc", "context_basket_brief");
editor.registerCommand("%cmd.budget", "%cmd.budget_desc", "context_basket_budget");
editor.registerCommand("%cmd.remove_here", "%cmd.remove_here_desc", "context_basket_remove_here");
editor.registerCommand("%cmd.clear", "%cmd.clear_desc", "context_basket_clear");

editor.addFileExplorerMenuItem({
  label: editor.t("menu.add"),
  scope: "file",
  handler: "context_basket_explorer_add",
});
editor.addTabMenuItem({
  label: editor.t("menu.add"),
  scope: "fileTab",
  handler: "context_basket_explorer_add",
});

// Keep markers and the panel current as buffers open, change and save.
let refreshQueued = false;
function queueRefresh(): void {
  if (refreshQueued) return;
  refreshQueued = true;
  editor.delay(150).then(async () => {
    refreshQueued = false;
    await refresh();
  });
}

registerHandler("context_basket_on_activated", (data: { buffer_id: number }) => {
  if (data && data.buffer_id !== panelBufferId && basket.items.length > 0) {
    const path = editor.getBufferPath(data.buffer_id);
    if (path && basket.items.some((it) => it.path === path)) decorateBuffer(data.buffer_id);
  }
});
registerHandler("context_basket_on_saved", () => {
  if (basket.items.length > 0) queueRefresh();
});
registerHandler("context_basket_on_closed", (data: { buffer_id: number }) => {
  if (data && data.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
  }
  if (data) decoratedBuffers.delete(data.buffer_id);
});

editor.on("buffer_activated", "context_basket_on_activated");
editor.on("after_file_open", "context_basket_on_saved");
editor.on("after_file_save", "context_basket_on_saved");
editor.on("after_file_revert", "context_basket_on_saved");
editor.on("buffer_closed", "context_basket_on_closed");

load();
if (basket.items.length > 0) queueRefresh();
editor.debug(`context-basket: loaded ${basket.items.length} pinned item(s)`);
