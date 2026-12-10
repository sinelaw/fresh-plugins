/// <reference path="./lib/fresh.d.ts" />
// Decode Lens — inline, human-readable annotations for the opaque values
// that litter logs, configs, fixtures and API payloads.
//
// As lines come into view, every recognised token gets a short dimmed note
// drawn right after it (virtual text — the buffer itself is never touched):
//
//   created_at: 1765386220          ▸ 2025-12-10 17:03:40 UTC · 1y ago
//   token: eyJhbGciOi…              ▸ JWT HS256 · sub alice · expired 3d ago
//   id: 01JEXK0T5P…                 ▸ ULID · 2024-12-07 09:12:44 UTC
//   payload: "SGVsbG8sIFdvcmxkIQ==" ▸ "Hello, World!"
//
// "Decode Lens: Inspect at Cursor" opens a side panel with everything the
// token holds (a JWT's header and claims pretty-printed, every time claim
// converted, a UUID's version and embedded clock, the full base64 text…).
//
// Recognised: Unix timestamps (seconds and milliseconds, years 2000–2100),
// JWTs, UUID v1/v6/v7, ULIDs, base64 / base64url that decodes to readable
// text, percent-encoded strings and \uXXXX escape runs.

const editor = getEditor();

// ─── Configuration ──────────────────────────────────────────────────────────

/** Virtual-text id prefix: every lens this plugin draws starts with it. */
const VT_PREFIX = "decode-lens:";
/** Mode of the inspect panel. */
const PANEL_MODE = "decode-lens-panel";
/** Lens notes longer than this are cut with an ellipsis. */
const MAX_LENS_CHARS = 60;
/** Lines longer than this are skipped (minified bundles, giant blobs). */
const MAX_LINE_CHARS = 20000;
/** Per-line cap so a pathological line can't flood the view. */
const MAX_LENSES_PER_LINE = 8;

// Plausible window for "this number is a date": 2000-01-01 .. 2100-01-01.
const MIN_EPOCH_S = 946684800;
const MAX_EPOCH_S = 4102444800;

type Kind = "time" | "jwt" | "id" | "text" | "warn";

/** Colours per kind, picked to read as "annotation", not as code. */
const COLORS: Record<Kind, [number, number, number]> = {
  time: [110, 190, 210],
  jwt: [220, 170, 90],
  id: [170, 150, 220],
  text: [130, 190, 120],
  warn: [230, 110, 100],
};

let enabled = true;

// ─── Small helpers ──────────────────────────────────────────────────────────

function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

/** `2026-12-10 17:03:40 UTC` — stable and unambiguous across locales. */
function fmtUtc(ms: number): string {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return "?";
  return (
    d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) +
    " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()) +
    " UTC"
  );
}

/** Compact distance from now: `3d ago`, `in 2h`, `just now`. */
function fmtRelative(ms: number): string {
  const diff = ms - Date.now();
  const abs = Math.abs(diff) / 1000;
  let text: string;
  if (abs < 45) return editor.t("rel.now");
  else if (abs < 3600) text = Math.round(abs / 60) + "m";
  else if (abs < 86400) text = Math.round(abs / 3600) + "h";
  else if (abs < 86400 * 45) text = Math.round(abs / 86400) + "d";
  else if (abs < 86400 * 365) text = Math.round(abs / (86400 * 30)) + "mo";
  else text = (abs / (86400 * 365.25)).toFixed(abs < 86400 * 365 * 10 ? 1 : 0).replace(/\.0$/, "") + "y";
  return diff < 0
    ? editor.t("rel.ago", { t: text })
    : editor.t("rel.in", { t: text });
}

function truncate(s: string, n: number): string {
  // Count code points so we never split a surrogate pair.
  const chars = Array.from(s);
  return chars.length <= n ? s : chars.slice(0, n - 1).join("") + "…";
}

/** Make decoded text safe to show on one line. */
function oneLine(s: string): string {
  return s
    .replace(/\r\n|\r|\n/g, "⏎")
    .replace(/\t/g, "→")
    .replace(/[\u0000-\u001f\u007f]/g, "·");
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP: Record<string, number> = {};
for (let i = 0; i < 64; i++) B64_LOOKUP[B64_ALPHABET[i]] = i;
B64_LOOKUP["-"] = 62;
B64_LOOKUP["_"] = 63;

/** Decode standard or url-safe base64 into bytes; null on bad input. */
function b64ToBytes(input: string): number[] | null {
  const s = input.replace(/=+$/, "");
  if (s.length % 4 === 1) return null;
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = B64_LOOKUP[s[i]];
    if (v === undefined) return null;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return out;
}

/** Strict UTF-8 decode; null if the bytes aren't valid UTF-8. */
function utf8Decode(bytes: number[]): string | null {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    let cp: number;
    let extra: number;
    if (b < 0x80) { cp = b; extra = 0; }
    else if (b >= 0xc2 && b < 0xe0) { cp = b & 0x1f; extra = 1; }
    else if (b >= 0xe0 && b < 0xf0) { cp = b & 0x0f; extra = 2; }
    else if (b >= 0xf0 && b < 0xf5) { cp = b & 0x07; extra = 3; }
    else return null;
    for (let k = 1; k <= extra; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    out += String.fromCodePoint(cp);
    i += extra + 1;
  }
  return out;
}

/** Share of characters that look like ordinary text. */
function printableRatio(s: string): number {
  if (s.length === 0) return 0;
  let good = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 127 && !(c >= 0x80 && c < 0xa0) && c !== 0xfffd)) good++;
  }
  return good / Array.from(s).length;
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch (_e) {
    return undefined;
  }
}

// ─── Decoders ───────────────────────────────────────────────────────────────

/** A recognised token: where it is in the line and what to say about it. */
interface Finding {
  /** UTF-16 offsets into the line. */
  start: number;
  end: number;
  kind: Kind;
  /** Short inline note. */
  lens: string;
  /** Lines for the inspect panel: [label, value, kind?]. */
  details: Array<[string, string, Kind?]>;
  /** What "Copy Decoded" puts on the clipboard. */
  copy: string;
  /** Panel heading. */
  title: string;
}

const TIME_CLAIMS = ["exp", "iat", "nbf", "auth_time", "updated_at"];

function decodeJwt(token: string): Omit<Finding, "start" | "end"> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const headerBytes = b64ToBytes(parts[0]);
  const payloadBytes = b64ToBytes(parts[1]);
  if (!headerBytes || !payloadBytes) return null;
  const headerText = utf8Decode(headerBytes);
  const payloadText = utf8Decode(payloadBytes);
  if (headerText === null || payloadText === null) return null;
  const header = tryJson(headerText) as Record<string, unknown> | undefined;
  const payload = tryJson(payloadText) as Record<string, unknown> | undefined;
  if (!header || typeof header !== "object" || !payload || typeof payload !== "object") return null;

  const alg = typeof header.alg === "string" ? header.alg : "?";
  const bits: string[] = ["JWT " + alg];
  let kind: Kind = "jwt";
  if (payload.sub !== undefined) bits.push("sub " + truncate(String(payload.sub), 24));
  else if (payload.email !== undefined) bits.push(truncate(String(payload.email), 28));
  if (typeof payload.exp === "number") {
    const expMs = payload.exp * 1000;
    if (expMs < Date.now()) {
      bits.push(editor.t("lens.expired", { rel: fmtRelative(expMs) }));
      kind = "warn";
    } else {
      bits.push(editor.t("lens.expires", { rel: fmtRelative(expMs) }));
    }
  } else {
    bits.push(editor.t("lens.no_exp"));
  }

  const details: Array<[string, string, Kind?]> = [];
  details.push(["section", editor.t("panel.header")]);
  for (const line of JSON.stringify(header, null, 2).split("\n")) details.push(["json", line]);
  details.push(["section", editor.t("panel.payload")]);
  for (const line of JSON.stringify(payload, null, 2).split("\n")) details.push(["json", line]);
  const times = TIME_CLAIMS.filter((k) => typeof payload[k] === "number");
  if (times.length > 0) {
    details.push(["section", editor.t("panel.time_claims")]);
    for (const k of times) {
      const ms = (payload[k] as number) * 1000;
      const past = ms < Date.now();
      details.push([k, fmtUtc(ms) + "  (" + fmtRelative(ms) + ")", k === "exp" && past ? "warn" : "time"]);
    }
  }
  details.push(["section", editor.t("panel.signature")]);
  const sig = b64ToBytes(parts[2]);
  details.push([editor.t("panel.bytes"), sig ? String(sig.length) : "?"]);
  details.push(["", editor.t("panel.not_verified"), "warn"]);

  return {
    kind,
    lens: bits.join(" · "),
    details,
    copy: JSON.stringify({ header, payload }, null, 2),
    title: "JWT",
  };
}

function decodeEpoch(digits: string): Omit<Finding, "start" | "end"> | null {
  const n = Number(digits);
  let ms: number;
  let unit: string;
  if (digits.length === 10 && n >= MIN_EPOCH_S && n < MAX_EPOCH_S) {
    ms = n * 1000;
    unit = editor.t("panel.unit_s");
  } else if (digits.length === 13 && n >= MIN_EPOCH_S * 1000 && n < MAX_EPOCH_S * 1000) {
    ms = n;
    unit = editor.t("panel.unit_ms");
  } else {
    return null;
  }
  const d = new Date(ms);
  return {
    kind: "time",
    lens: fmtUtc(ms) + " · " + fmtRelative(ms),
    details: [
      [editor.t("panel.unit"), unit],
      ["UTC", fmtUtc(ms), "time"],
      ["ISO 8601", d.toISOString(), "time"],
      [editor.t("panel.relative"), fmtRelative(ms), "time"],
      [editor.t("panel.weekday"), ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]],
    ],
    copy: d.toISOString(),
    title: editor.t("panel.title_time"),
  };
}

function decodeUuid(uuid: string): Omit<Finding, "start" | "end"> | null {
  const hex = uuid.replace(/-/g, "").toLowerCase();
  const version = parseInt(hex[12], 16);
  let ms: number | null = null;
  if (version === 7) {
    ms = parseInt(hex.slice(0, 12), 16);
  } else if (version === 1 || version === 6) {
    // 60-bit count of 100ns intervals since 1582-10-15.
    const tHex = version === 1
      ? hex.slice(13, 16) + hex.slice(8, 12) + hex.slice(0, 8)
      : hex.slice(0, 12) + hex.slice(13, 16);
    const ticks = parseInt(tHex, 16); // < 2^60, ms precision survives
    ms = ticks / 10000 - 12219292800000;
  } else {
    return null; // v4 & friends are just random — nothing to say.
  }
  if (!(ms > MIN_EPOCH_S * 1000 - 1 && ms < MAX_EPOCH_S * 1000)) return null;
  return {
    kind: "id",
    lens: "UUIDv" + version + " · " + fmtUtc(ms) + " · " + fmtRelative(ms),
    details: [
      [editor.t("panel.version"), String(version)],
      [editor.t("panel.created"), fmtUtc(ms), "time"],
      [editor.t("panel.relative"), fmtRelative(ms), "time"],
      ["ISO 8601", new Date(ms).toISOString(), "time"],
    ],
    copy: new Date(ms).toISOString(),
    title: "UUIDv" + version,
  };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function decodeUlid(ulid: string): Omit<Finding, "start" | "end"> | null {
  let ms = 0;
  for (let i = 0; i < 10; i++) {
    const v = CROCKFORD.indexOf(ulid[i]);
    if (v < 0) return null;
    ms = ms * 32 + v;
  }
  if (!(ms >= MIN_EPOCH_S * 1000 && ms < MAX_EPOCH_S * 1000)) return null;
  // Real ULIDs have a mixed tail; all-letters runs are usually just words.
  if (!/[0-9]/.test(ulid) || !/[A-Z]/.test(ulid.slice(10))) return null;
  return {
    kind: "id",
    lens: "ULID · " + fmtUtc(ms) + " · " + fmtRelative(ms),
    details: [
      [editor.t("panel.created"), fmtUtc(ms), "time"],
      [editor.t("panel.relative"), fmtRelative(ms), "time"],
      ["ISO 8601", new Date(ms).toISOString(), "time"],
      [editor.t("panel.random"), ulid.slice(10)],
    ],
    copy: new Date(ms).toISOString(),
    title: "ULID",
  };
}

function decodeBase64(token: string): Omit<Finding, "start" | "end"> | null {
  const body = token.replace(/=+$/, "");
  // Plain words and identifiers are valid base64 too; demand some entropy.
  if (body.length < 12) return null;
  if (!/[0-9+/_-]/.test(body) && !/=$/.test(token)) {
    if (!(/[a-z]/.test(body) && /[A-Z]/.test(body) && body.length >= 16)) return null;
  }
  if (/^[0-9a-fA-F]+$/.test(body)) return null; // that's hex, not base64
  if (/^[0-9]+$/.test(body)) return null;
  const bytes = b64ToBytes(token);
  if (!bytes || bytes.length < 6) return null;
  const text = utf8Decode(bytes);
  if (text === null || printableRatio(text) < 0.95) return null;
  // Text that is itself a run of letters only with no space is suspicious
  // (random identifiers sometimes decode to Latin-1-ish noise); keep it if
  // it has spaces, punctuation or looks like JSON/URL.
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const json = tryJson(trimmed);
  const details: Array<[string, string, Kind?]> = [
    [editor.t("panel.bytes"), String(bytes.length)],
  ];
  if (json !== undefined && typeof json === "object" && json !== null) {
    details.push(["section", "JSON"]);
    for (const line of JSON.stringify(json, null, 2).split("\n")) details.push(["json", line]);
  } else {
    details.push(["section", editor.t("panel.decoded")]);
    for (const line of text.split("\n")) details.push(["text", line]);
  }
  return {
    kind: "text",
    lens: "“" + truncate(oneLine(text), MAX_LENS_CHARS - 2) + "”",
    details,
    copy: text,
    title: "Base64",
  };
}

function decodePercent(token: string): Omit<Finding, "start" | "end"> | null {
  let text: string;
  try {
    text = decodeURIComponent(token.replace(/\+/g, " "));
  } catch (_e) {
    return null;
  }
  if (text === token) return null;
  return {
    kind: "text",
    lens: "“" + truncate(oneLine(text), MAX_LENS_CHARS - 2) + "”",
    details: [["section", editor.t("panel.decoded")], ["text", text]],
    copy: text,
    title: editor.t("panel.title_url"),
  };
}

function decodeUnicodeEscapes(token: string): Omit<Finding, "start" | "end"> | null {
  const text = token.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g, (_m, a, b) => {
    const cp = parseInt(a || b, 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : "?";
  });
  // Two \uXXXX escapes forming a surrogate pair already join up in a JS
  // string; a lone half would print as garbage, so show it as U+FFFD.
  const fixed = text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "�");
  return {
    kind: "text",
    lens: "“" + truncate(oneLine(fixed), MAX_LENS_CHARS - 2) + "”",
    details: [["section", editor.t("panel.decoded")], ["text", fixed]],
    copy: fixed,
    title: editor.t("panel.title_unicode"),
  };
}

// Order matters: earlier detectors claim their span first, so the base64
// detector never re-annotates a JWT segment, etc.
interface Detector {
  re: RegExp;
  decode: (m: RegExpExecArray) => Omit<Finding, "start" | "end"> | null;
  /** Characters that must not touch the match on either side. */
  boundary: RegExp;
}

const DETECTORS: Detector[] = [
  {
    re: /eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g,
    decode: (m) => decodeJwt(m[0]),
    boundary: /[A-Za-z0-9_.-]/,
  },
  {
    re: /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
    decode: (m) => decodeUuid(m[0]),
    boundary: /[A-Za-z0-9_-]/,
  },
  {
    re: /[0-7][0-9A-HJKMNP-TV-Z]{25}/g,
    decode: (m) => decodeUlid(m[0]),
    boundary: /[A-Za-z0-9_]/,
  },
  {
    re: /[0-9]{13}|[0-9]{10}/g,
    decode: (m) => decodeEpoch(m[0]),
    boundary: /[A-Za-z0-9_.]/,
  },
  {
    // The whole word-run around the escapes, so `café à la crème`
    // reads back as one string rather than three lone letters.
    re: /\w*(?:\\u\{[0-9a-fA-F]{1,6}\}|\\u[0-9a-fA-F]{4})(?:[^"'`\\\n]{0,16}?(?:\\u\{[0-9a-fA-F]{1,6}\}|\\u[0-9a-fA-F]{4}))*\w*/g,
    decode: (m) => decodeUnicodeEscapes(m[0]),
    boundary: /$^/,
  },
  {
    re: /[A-Za-z0-9._~+-]*(?:%[0-9A-Fa-f]{2}[A-Za-z0-9._~+-]*){2,}(?:%[0-9A-Fa-f]{2})*[A-Za-z0-9._~+-]*/g,
    decode: (m) => decodePercent(m[0]),
    boundary: /[%]/,
  },
  {
    re: /[A-Za-z0-9+/]{12,}={0,2}|[A-Za-z0-9_-]{16,}/g,
    decode: (m) => decodeBase64(m[0]),
    // `=` may precede a value (`payload=SGVs…`); trailing `=` is consumed.
    boundary: /[A-Za-z0-9+/_-]/,
  },
];

/** Find every decodable token in one line, non-overlapping, left to right. */
function scanLine(line: string): Finding[] {
  if (line.length === 0 || line.length > MAX_LINE_CHARS) return [];
  const found: Finding[] = [];
  const taken: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) => taken.some(([a, b]) => s < b && e > a);

  for (const det of DETECTORS) {
    det.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = det.re.exec(line)) !== null) {
      if (m[0].length === 0) {
        det.re.lastIndex++;
        continue;
      }
      const s = m.index;
      const e = s + m[0].length;
      const before = s > 0 ? line[s - 1] : "";
      const after = e < line.length ? line[e] : "";
      if ((before && det.boundary.test(before)) || (after && det.boundary.test(after))) continue;
      if (overlaps(s, e)) continue;
      const res = det.decode(m);
      if (!res) continue;
      taken.push([s, e]);
      found.push({ start: s, end: e, ...res });
      if (found.length >= MAX_LENSES_PER_LINE) break;
    }
    if (found.length >= MAX_LENSES_PER_LINE) break;
  }
  found.sort((a, b) => a.start - b.start);
  return found;
}

// ─── Inline lenses ──────────────────────────────────────────────────────────

/** Byte offset of a UTF-16 index within `line`. */
function byteOffset(line: string, index: number): number {
  return editor.utf8ByteLength(line.slice(0, index));
}

function drawLine(bufferId: number, byteStart: number, byteEnd: number, content: string): void {
  editor.clearVirtualTextsInRange(bufferId, VT_PREFIX, byteStart, byteEnd + 1);
  if (!enabled) return;
  for (const f of scanLine(content)) {
    // Hang the note after the token's closing quote and separator, so
    // `"id": "0193…",` reads as `"id": "0193…", ▸ UUIDv7 …` instead of
    // splitting the string or the punctuation.
    let e = f.end;
    if (e < content.length && "\"'`".includes(content[e])) e++;
    if (e < content.length && ",;".includes(content[e])) e++;
    const anchor = byteStart + byteOffset(content, e);
    editor.addVirtualTextStyled(
      bufferId,
      VT_PREFIX + bufferId + ":" + anchor,
      anchor,
      // Mid-line the note needs its own gap; at end of line the editor's
      // inlay padding already provides one.
      (e < content.replace(/\r?\n$/, "").length ? " ▸ " : "▸ ") + truncate(f.lens, MAX_LENS_CHARS),
      { fg: COLORS[f.kind], italic: true },
      true, // before the character at `anchor` (the newline at end of line)
    );
  }
}

editor.on("lines_changed", (data) => {
  if (!enabled) return;
  if (data.buffer_id === panelBufferId) return;
  for (const line of data.lines) {
    drawLine(data.buffer_id, line.byte_start, line.byte_end, line.content);
  }
});

function redrawAll(): void {
  for (const b of editor.listBuffers()) {
    editor.removeVirtualTextsByPrefix(b.id, VT_PREFIX);
    if (enabled) editor.refreshLines(b.id);
  }
}

// ─── Inspect panel ──────────────────────────────────────────────────────────

let panelBufferId: number | null = null;
let panelSplitId: number | null = null;

/** Read the cursor's line and return it with the cursor's UTF-16 column. */
async function cursorLine(): Promise<{ text: string; col: number } | null> {
  const bufferId = editor.getActiveBufferId();
  const pos = editor.getCursorPosition();
  const cur = editor.getPrimaryCursor();
  const lineNo = cur && cur.line !== null && cur.line !== undefined ? cur.line : editor.getCursorLine();
  const start = await editor.getLineStartPosition(lineNo);
  const end = await editor.getLineEndPosition(lineNo);
  if (start === null || end === null) return null;
  const text = await editor.getBufferText(bufferId, start, end);
  // Walk to the UTF-16 index that corresponds to the cursor's byte offset.
  let bytes = start;
  let col = 0;
  for (const ch of text) {
    if (bytes >= pos) break;
    bytes += editor.utf8ByteLength(ch);
    col += ch.length;
  }
  return { text, col };
}

async function findingAtCursor(): Promise<Finding | null> {
  const line = await cursorLine();
  if (!line) return null;
  const all = scanLine(line.text);
  // Cursor inside a token, or sitting just after it.
  return all.find((f) => line.col >= f.start && line.col <= f.end) ?? null;
}

function panelEntries(f: Finding, token: string): TextPropertyEntry[] {
  const out: TextPropertyEntry[] = [];
  const dim: [number, number, number] = [140, 140, 150];
  out.push({
    text: " Decode Lens · " + f.title + "\n",
    style: { fg: COLORS[f.kind], bold: true },
  });
  out.push({ text: " " + truncate(token, 100) + "\n\n", style: { fg: dim } });
  for (const [label, value, kind] of f.details) {
    if (label === "section") {
      out.push({ text: "\n " + value + "\n", style: { bold: true, underline: true } });
    } else if (label === "json" || label === "text") {
      out.push({ text: "   " + value + "\n", style: label === "json" ? { fg: COLORS.text } : {} });
    } else if (label === "") {
      out.push({ text: "\n " + value + "\n", style: { fg: COLORS[kind ?? "warn"], italic: true } });
    } else {
      const padded = (label + ":").padEnd(14, " ");
      out.push({
        text: " " + padded + value + "\n",
        inlineOverlays: [
          { start: 1, end: 1 + editor.utf8ByteLength(padded), style: { fg: dim } },
          ...(kind
            ? [{
              start: 1 + editor.utf8ByteLength(padded),
              end: 1 + editor.utf8ByteLength(padded + value),
              style: { fg: COLORS[kind] },
            }]
            : []),
        ],
      });
    }
  }
  out.push({ text: "\n " + editor.t("panel.footer") + "\n", style: { fg: dim, italic: true } });
  return out;
}

registerHandler("decode_lens_inspect", async () => {
  const f = await findingAtCursor();
  if (!f) {
    editor.setStatus(editor.t("status.nothing_here"));
    return;
  }
  const line = await cursorLine();
  const token = line ? line.text.slice(f.start, f.end) : "";
  const entries = panelEntries(f, token);
  if (panelBufferId !== null && editor.getBufferInfo(panelBufferId)) {
    editor.setVirtualBufferContent(panelBufferId, entries);
  } else {
    const res = await editor.createVirtualBufferInSplit({
      name: "*Decode Lens*",
      mode: PANEL_MODE,
      readOnly: true,
      editingDisabled: true,
      showLineNumbers: false,
      direction: "vertical",
      ratio: 0.55,
      lineWrap: false,
      entries,
    });
    panelBufferId = res.bufferId;
    panelSplitId = res.splitId;
  }
  editor.setStatus(editor.t("status.inspecting", { what: f.title }));
});

registerHandler("decode_lens_close_panel", () => {
  // Close the pane first so focus falls back to the file, then the buffer.
  if (panelSplitId !== null) editor.closeSplit(panelSplitId);
  if (panelBufferId !== null) editor.closeBuffer(panelBufferId, true);
  panelBufferId = null;
  panelSplitId = null;
});

editor.on("buffer_closed", (data) => {
  if (data.buffer_id === panelBufferId) {
    panelBufferId = null;
    panelSplitId = null;
  }
});

registerHandler("decode_lens_copy", async () => {
  const f = await findingAtCursor();
  if (!f) {
    editor.setStatus(editor.t("status.nothing_here"));
    return;
  }
  editor.setClipboard(f.copy);
  editor.setStatus(editor.t("status.copied", { what: f.title }));
});

registerHandler("decode_lens_toggle", () => {
  enabled = !enabled;
  redrawAll();
  editor.setStatus(editor.t(enabled ? "status.enabled" : "status.disabled"));
});

registerHandler("decode_lens_refresh", () => {
  redrawAll();
  editor.setStatus(editor.t("status.refreshed"));
});

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "decode_lens_toggle", null);
editor.registerCommand("%cmd.inspect", "%cmd.inspect_desc", "decode_lens_inspect", null);
editor.registerCommand("%cmd.copy", "%cmd.copy_desc", "decode_lens_copy", null);
editor.registerCommand("%cmd.refresh", "%cmd.refresh_desc", "decode_lens_refresh", null);

editor.defineMode(PANEL_MODE, [
  ["q", "decode_lens_close_panel"],
  ["Escape", "decode_lens_close_panel"],
], true, false, true);

// Lenses for whatever is already on screen when the plugin loads.
redrawAll();
editor.debug("Decode Lens plugin loaded");
