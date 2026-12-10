/// <reference path="./lib/fresh.d.ts" />

/**
 * CSV/TSV Spreadsheet Plugin for Fresh Editor
 *
 * Lines a CSV/TSV file's columns up in place: on the lines the editor
 * shows, each delimiter is drawn as padding and a `│` rule (a conceal).
 * The text itself is unchanged and edits as usual, and only the lines on
 * screen are processed, so a large file is never read whole.
 */

const editor = getEditor();

// Track which buffers have CSV view enabled
const csvBuffers = new Set<number>();

// Config per buffer
interface CsvConfig {
  delimiter: string;
  /** Each column's width, in terminal columns. */
  columnWidths: number[];
}
const bufferConfigs = new Map<number, CsvConfig>();

// Constants
const MIN_COL_WIDTH = 6;
const MAX_COL_WIDTH = 24;
const CONCEAL_NAMESPACE = "csv-columns";

/**
 * Check if a file path is a CSV/TSV file
 */
function isCsvPath(path: string | null): boolean {
  if (!path) return false;
  const ext = editor.pathExtname(path).toLowerCase();
  return ext === ".csv" || ext === ".tsv";
}

/**
 * Detect delimiter from content
 */
function detectDelimiter(content: string): string {
  const firstLine = content.split("\n")[0] || "";
  const counts: Record<string, number> = { "\t": 0, ",": 0, ";": 0, "|": 0 };

  let inQuotes = false;
  for (const char of firstLine) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char in counts) counts[char]++;
  }

  if (counts["\t"] > 0) return "\t";
  if (counts[","] > 0) return ",";
  if (counts[";"] > 0) return ";";
  if (counts["|"] > 0) return "|";
  return ",";
}

/**
 * The indices in `line` of the delimiters that separate fields: those
 * outside double quotes. (An escaped quote, `""`, toggles twice.)
 */
function delimiterIndices(line: string, delimiter: string): number[] {
  const indices: number[] = [];
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char === delimiter) indices.push(i);
  }
  return indices;
}

/** A line's text without its line ending. */
function lineText(content: string): string {
  return content.replace(/\r?\n$/, "");
}

/**
 * Sample column widths from the start of the buffer: each column as wide
 * as its widest field there (as shown, quotes included), within
 * MIN_COL_WIDTH..MAX_COL_WIDTH.
 */
async function sampleColumnWidths(bufferId: number): Promise<CsvConfig> {
  const info = editor.getBufferInfo(bufferId);
  const length = info?.length || 0;
  const sampleBytes = Math.min(length, 10000);
  const content = await editor.getBufferText(bufferId, 0, sampleBytes) || "";

  const delimiter = detectDelimiter(content);
  const lines = content.split("\n");
  // A sample that stops mid-file ends in part of a line.
  if (sampleBytes < length) lines.pop();

  const widths: number[] = [];
  for (const raw of lines.slice(0, 50)) {
    const line = lineText(raw);
    if (line.trim() === "") continue;
    let fieldStart = 0;
    const ends = [...delimiterIndices(line, delimiter), line.length];
    ends.forEach((end, col) => {
      const width = Math.min(editor.stringWidth(line.slice(fieldStart, end)), MAX_COL_WIDTH);
      widths[col] = Math.max(widths[col] ?? MIN_COL_WIDTH, width);
      fieldStart = end + 1;
    });
  }

  return { delimiter, columnWidths: widths };
}

/**
 * Draw one line's delimiters as padding and a rule, replacing what was
 * drawn for it before. A field wider than its column pushes the rest of
 * its row right rather than being cut: hiding part of it would hide text
 * that is still there to edit.
 */
function alignLine(
  bufferId: number,
  config: CsvConfig,
  byteStart: number,
  byteEnd: number,
  content: string,
): void {
  editor.clearConcealsInRangeForNamespace(bufferId, CONCEAL_NAMESPACE, byteStart, byteEnd);
  const line = lineText(content);
  let fieldStart = 0;
  delimiterIndices(line, config.delimiter).forEach((at, col) => {
    const width = config.columnWidths[col] ?? MIN_COL_WIDTH;
    const shown = editor.stringWidth(line.slice(fieldStart, at));
    const offset = byteStart + editor.utf8ByteLength(line.slice(0, at));
    const delimiterBytes = editor.utf8ByteLength(config.delimiter);
    editor.addConceal(
      bufferId,
      CONCEAL_NAMESPACE,
      offset,
      offset + delimiterBytes,
      " ".repeat(Math.max(0, width - shown)) + " │ ",
      null,
    );
    fieldStart = at + 1;
  });
}

/**
 * Align the lines the editor is about to show
 */
editor.on("lines_changed", (data) => {
  const config = bufferConfigs.get(data.buffer_id);
  if (!config) return;
  for (const line of data.lines) {
    alignLine(data.buffer_id, config, line.byte_start, line.byte_end, line.content);
  }
});

/**
 * Enable CSV view for buffer
 */
async function enableCsvView(bufferId: number): Promise<void> {
  if (csvBuffers.has(bufferId)) return;

  const config = await sampleColumnWidths(bufferId);
  bufferConfigs.set(bufferId, config);
  csvBuffers.add(bufferId);

  // Sends the lines on screen to lines_changed again.
  editor.refreshLines(bufferId);

  editor.setStatus(`Spreadsheet: ${config.columnWidths.length} columns`);
}

/**
 * Disable CSV view for buffer
 */
function disableCsvView(bufferId: number): void {
  if (!csvBuffers.has(bufferId)) return;

  csvBuffers.delete(bufferId);
  bufferConfigs.delete(bufferId);

  editor.clearConcealNamespace(bufferId, CONCEAL_NAMESPACE);
  editor.refreshLines(bufferId);

  editor.setStatus("Text view");
}

/**
 * Toggle CSV view
 */
async function toggleCsvView(): Promise<void> {
  const bufferId = editor.getActiveBufferId();
  if (bufferId === null || bufferId === undefined) {
    editor.setStatus("No buffer");
    return;
  }

  if (!isCsvPath(editor.getBufferPath(bufferId))) {
    editor.setStatus("Not a CSV/TSV file");
    return;
  }

  if (csvBuffers.has(bufferId)) {
    disableCsvView(bufferId);
  } else {
    await enableCsvView(bufferId);
  }
}

registerHandler("csv_toggle", toggleCsvView);
registerHandler("csv_open", toggleCsvView);

registerHandler("onCsvBufferClosed", function(data: { buffer_id: number }): void {
  csvBuffers.delete(data.buffer_id);
  bufferConfigs.delete(data.buffer_id);
});

// Register
editor.on("buffer_closed", "onCsvBufferClosed");

editor.registerCommand("%cmd.toggle", "%cmd.toggle_desc", "csv_toggle", null);
editor.registerCommand("%cmd.open", "%cmd.open_desc", "csv_open", null);

editor.debug("CSV plugin loaded");
