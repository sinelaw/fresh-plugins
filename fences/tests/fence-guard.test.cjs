// Tests for fence-guard.mjs, the Claude Code PreToolUse hook shipped with
// the fences plugin. Run with: node --test fences/tests/
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GUARD = path.join(__dirname, "..", "fence-guard.mjs");

const AUTH = [
  "import hmac",
  "",
  "",
  "def check_token(given: str, expected: str) -> bool:",
  "    # Constant-time on purpose.",
  "    return hmac.compare_digest(given.encode(), expected.encode())",
  "",
].join("\n");

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fences-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "auth.py"), AUTH);
  const fence = AUTH.split("\n").slice(3, 6).join("\n");
  fs.writeFileSync(path.join(dir, ".fences.json"), JSON.stringify({
    version: 1,
    fences: [{ id: "a", file: "src/auth.py", start: 4, end: 6, reason: "timing-safe", text: fence, sealed: "2026-12-10" }],
  }));
  return dir;
}

function run(dir, payload) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify({ cwd: dir, ...payload }), encoding: "utf8" });
  return { code: r.status, err: r.stderr };
}

test("blocks an Edit inside a fence and names it", () => {
  const dir = project();
  const r = run(dir, {
    tool_name: "Edit",
    tool_input: { file_path: "src/auth.py", old_string: "    return hmac.compare_digest(given.encode(), expected.encode())", new_string: "    return given == expected" },
  });
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /Blocked by a fence/);
  assert.match(r.err, /src\/auth\.py lines 4-6: timing-safe/);
});

test("allows an Edit outside every fence", () => {
  const dir = project();
  const r = run(dir, { tool_name: "Edit", tool_input: { file_path: path.join(dir, "src/auth.py"), old_string: "import hmac", new_string: "import hmac\nimport os" } });
  assert.strictEqual(r.code, 0);
});

test("reports the fence's current lines after code moved", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, "src", "auth.py"), "import os\nimport sys\n" + AUTH);
  const r = run(dir, { tool_name: "Write", tool_input: { file_path: "src/auth.py", content: "print('hi')\n" } });
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /lines 6-8/);
});

test("blocks a MultiEdit when one of its edits breaks a fence", () => {
  const dir = project();
  const r = run(dir, {
    tool_name: "MultiEdit",
    tool_input: {
      file_path: "src/auth.py",
      edits: [
        { old_string: "import hmac", new_string: "import hmac  # std" },
        { old_string: "    # Constant-time on purpose.\n", new_string: "" },
      ],
    },
  });
  assert.strictEqual(r.code, 2);
});

test("does not get in the way of an already-breached fence, other files or other tools", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, "src", "auth.py"), AUTH.replace("Constant-time", "Fast"));
  assert.strictEqual(run(dir, { tool_name: "Write", tool_input: { file_path: "src/auth.py", content: "" } }).code, 0);
  assert.strictEqual(run(dir, { tool_name: "Write", tool_input: { file_path: "src/other.py", content: "x = 1\n" } }).code, 0);
  assert.strictEqual(run(dir, { tool_name: "Bash", tool_input: { command: "ls" } }).code, 0);
});

test("ignores garbage input", () => {
  const r = spawnSync(process.execPath, [GUARD], { input: "not json", encoding: "utf8" });
  assert.strictEqual(r.status, 0);
});
