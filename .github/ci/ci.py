#!/usr/bin/env python3
"""CI checks for the fresh-plugins repository.

Subcommands:

  static     Checks that need no editor: every JSON file parses, every
             package.json validates against Fresh's package schema, every theme
             validates against the theme schema, the files a manifest points at
             exist, grammars are well-formed YAML, and each package's own
             validate.sh and tests/*.test.cjs pass.
  install    Starts a headless Fresh daemon in a throwaway HOME and installs
             every package through Fresh's own package manager (see
             install-driver.ts), then checks that each plugin loaded and each
             grammar registered.
  api-check  Runs `fresh --cmd script check` on every plugin entry: parses it
             and flags `editor.*` calls the installed Fresh does not have.
             Needs `install` to have run first (it writes the API types).
  typecheck  Runs `tsc` on every plugin against the installed Fresh's
             declarations (strict: any type error fails).

Requires Python 3.9+, plus jsonschema and PyYAML for `static`.

Run locally (with `fresh` on PATH; the sandbox goes to ./.ci-sandbox):

  python3 .github/ci/ci.py static --schemas DIR   # DIR: Fresh's plugins/schemas
  python3 .github/ci/ci.py install                # or: install --only calculator
  python3 .github/ci/ci.py api-check
  python3 .github/ci/ci.py typecheck --tsc PATH_TO_TSC
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CI_DIR = Path(__file__).resolve().parent
SKIP_DIRS = {".git", "node_modules", "examples", ".github"}

KIND_DIRS = {
    "plugin": "plugins",
    "theme": "themes",
    "language": "languages",
    "bundle": "bundles",
}

GITHUB = os.environ.get("GITHUB_ACTIONS") == "true"
failures: list[str] = []
warnings: list[str] = []


# --------------------------------------------------------------------------- #
# Reporting
# --------------------------------------------------------------------------- #


def fail(path: Path | str, msg: str, line: int | None = None) -> None:
    rel = _rel(path)
    failures.append(f"{rel}{':' + str(line) if line else ''}: {msg}")
    if GITHUB:
        loc = f",line={line}" if line else ""
        print(f"::error file={rel}{loc}::{msg}")
    else:
        print(f"  FAIL {rel}{':' + str(line) if line else ''}: {msg}")


def warn(path: Path | str, msg: str, line: int | None = None) -> None:
    rel = _rel(path)
    warnings.append(f"{rel}: {msg}")
    if GITHUB:
        loc = f",line={line}" if line else ""
        print(f"::warning file={rel}{loc}::{msg}")
    else:
        print(f"  WARN {rel}{':' + str(line) if line else ''}: {msg}")


def ok(msg: str) -> None:
    print(f"  ok   {msg}")


def _rel(path: Path | str) -> str:
    p = Path(path)
    try:
        return str(p.resolve().relative_to(ROOT))
    except ValueError:
        return str(path)


def group(title: str) -> None:
    print(f"::group::{title}" if GITHUB else f"\n== {title}")


def endgroup() -> None:
    if GITHUB:
        print("::endgroup::")


def summary(markdown: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(markdown + "\n")


def finish() -> int:
    print()
    print(f"{len(failures)} failure(s), {len(warnings)} warning(s)")
    for f in failures:
        print(f"  - {f}")
    return 1 if failures else 0


# --------------------------------------------------------------------------- #
# Package discovery
# --------------------------------------------------------------------------- #


class Package:
    def __init__(self, manifest_path: Path):
        self.manifest_path = manifest_path
        self.dir = manifest_path.parent
        self.manifest: dict = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.name: str = self.manifest.get("name", "")
        self.type: str = self.manifest.get("type", "")
        self.fresh: dict = self.manifest.get("fresh", {}) or {}

    @property
    def rel(self) -> str:
        return _rel(self.dir)

    def plugin_entries(self) -> list[Path]:
        """Plugin source files the editor will load for this package."""
        if self.type == "plugin":
            entry = self.fresh.get("entry") or self.fresh.get("main") or f"{self.name}.ts"
            return [self.dir / entry]
        if self.type == "bundle":
            return [self.dir / p["entry"] for p in self.fresh.get("plugins", []) if "entry" in p]
        return []

    def grammars(self) -> list[dict]:
        if self.type == "language" and "grammar" in self.fresh:
            return [self.fresh["grammar"]]
        if self.type == "bundle":
            return [l["grammar"] for l in self.fresh.get("languages", []) if "grammar" in l]
        return []

    def theme_files(self) -> list[Path]:
        if self.type == "theme":
            return sorted(p for p in self.dir.glob("*.json") if p.name != "package.json")
        if self.type == "bundle":
            return [self.dir / t["file"] for t in self.fresh.get("themes", []) if "file" in t]
        return []


def discover() -> list[Package]:
    found = []
    for path in sorted(ROOT.rglob("package.json")):
        rel_parts = path.relative_to(ROOT).parts
        if any(part in SKIP_DIRS for part in rel_parts[:-1]):
            continue
        found.append(Package(path))
    return found


def all_files(pattern: str):
    for path in sorted(ROOT.rglob(pattern)):
        if not any(part in {".git", "node_modules"} for part in path.relative_to(ROOT).parts):
            yield path


# --------------------------------------------------------------------------- #
# static
# --------------------------------------------------------------------------- #


def cmd_static(args: argparse.Namespace) -> int:
    import jsonschema
    import yaml

    schema_dir = Path(args.schemas).resolve()
    package_schema = json.loads((schema_dir / "package.schema.json").read_text())
    theme_schema = json.loads((schema_dir / "theme.schema.json").read_text())
    PkgValidator = jsonschema.validators.validator_for(package_schema)
    ThemeValidator = jsonschema.validators.validator_for(theme_schema)
    pkg_validator = PkgValidator(package_schema)
    theme_validator = ThemeValidator(theme_schema)

    group("JSON files parse")
    for path in all_files("*.json"):
        try:
            json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, UnicodeDecodeError) as e:
            fail(path, f"invalid JSON: {e}")
    ok("all *.json files parse")
    endgroup()

    try:
        packages = discover()
    except ValueError:
        return finish()

    group("package.json manifests")
    names: dict[str, str] = {}
    for pkg in packages:
        errors = sorted(pkg_validator.iter_errors(pkg.manifest), key=lambda e: list(e.path))
        for e in errors:
            where = "/".join(str(p) for p in e.absolute_path) or "(root)"
            fail(pkg.manifest_path, f"schema: {where}: {e.message}")
        if pkg.name in names:
            fail(pkg.manifest_path, f"package name '{pkg.name}' is also used by {names[pkg.name]}")
        names[pkg.name] = pkg.rel
        if pkg.type not in KIND_DIRS:
            fail(pkg.manifest_path, f"unknown type '{pkg.type}'")
            continue
        check_manifest_files(pkg)
        if not errors:
            ok(f"{pkg.rel} ({pkg.type})")
    endgroup()

    group("Theme files")
    for pkg in packages:
        for theme in pkg.theme_files():
            if not theme.is_file():
                continue  # reported by check_manifest_files
            data = json.loads(theme.read_text(encoding="utf-8"))
            errors = list(theme_validator.iter_errors(data))
            for e in errors:
                where = "/".join(str(p) for p in e.absolute_path) or "(root)"
                fail(theme, f"theme schema: {where}: {e.message}")
            if not errors:
                ok(_rel(theme))
    endgroup()

    group("Grammars")
    for pkg in packages:
        for grammar in pkg.grammars():
            path = pkg.dir / grammar.get("file", "")
            if not path.is_file():
                continue  # reported by check_manifest_files
            try:
                data = yaml.safe_load(path.read_text(encoding="utf-8"))
            except yaml.YAMLError as e:
                fail(path, f"invalid YAML: {e}")
                continue
            if not isinstance(data, dict) or not isinstance(data.get("contexts"), dict):
                fail(path, "grammar has no 'contexts' mapping")
                continue
            if "main" not in data["contexts"]:
                fail(path, "grammar has no 'main' context")
                continue
            if "extends" in data:
                fail(path, "'extends' (grammar inheritance) is not supported by Fresh")
                continue
            ok(_rel(path))
    endgroup()

    group("Package validate.sh scripts")
    env = dict(os.environ, FRESH_PACKAGE_SCHEMA=str(schema_dir / "package.schema.json"))
    for script in all_files("validate.sh"):
        run_check(["bash", str(script)], script, cwd=script.parent, env=env)
    endgroup()

    group("Package tests (node --test)")
    tests = [str(p) for p in all_files("*.test.cjs")]
    if tests and shutil.which("node"):
        run_check(["node", "--test", *tests], "tests", cwd=ROOT)
    elif tests:
        warn("tests", "node not found; skipped")
    endgroup()

    return finish()


def check_manifest_files(pkg: Package) -> None:
    def need(rel: str, what: str) -> None:
        if not (pkg.dir / rel).is_file():
            fail(pkg.manifest_path, f"{what} '{rel}' does not exist")

    for entry in pkg.plugin_entries():
        if not entry.is_file() and not entry.with_suffix(".js").is_file():
            fail(pkg.manifest_path, f"plugin entry '{_rel(entry)}' does not exist")
    for grammar in pkg.grammars():
        if "file" in grammar:
            need(grammar["file"], "grammar file")
    if pkg.type == "bundle":
        for theme in pkg.fresh.get("themes", []):
            if "file" in theme:
                need(theme["file"], "theme file")
        if not any(pkg.fresh.get(k) for k in ("languages", "plugins", "themes")):
            fail(pkg.manifest_path, "bundle defines no languages, plugins or themes")
    if pkg.type == "language" and not any(k in pkg.fresh for k in ("grammar", "language", "lsp")):
        fail(pkg.manifest_path, "language package defines none of grammar, language, lsp")
    if pkg.type == "theme" and not pkg.theme_files():
        fail(pkg.manifest_path, "theme package has no theme .json files")


def run_check(cmd: list[str], label, cwd: Path, env=None) -> bool:
    result = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
    if result.returncode != 0:
        output = (result.stdout + result.stderr).strip()
        print(output)
        fail(label, f"`{' '.join(Path(c).name if i < 2 else c for i, c in enumerate(cmd))}` failed")
        return False
    ok(_rel(label) if isinstance(label, Path) else label)
    return True


# --------------------------------------------------------------------------- #
# Sandbox shared by install / api-check / typecheck
# --------------------------------------------------------------------------- #


def sandbox_env(home: Path) -> dict:
    env = dict(os.environ)
    env.update(
        HOME=str(home / "home"),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_DATA_HOME=str(home / "data"),
        XDG_STATE_HOME=str(home / "state"),
        XDG_CACHE_HOME=str(home / "cache"),
        TERM=env.get("TERM", "xterm-256color"),
    )
    env.pop("FRESH_SESSION", None)
    for key in ("HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    return env


def config_dir(home: Path) -> Path:
    return home / "config" / "fresh"


# --------------------------------------------------------------------------- #
# install
# --------------------------------------------------------------------------- #


def cmd_install(args: argparse.Namespace) -> int:
    fresh = shutil.which(args.fresh) or args.fresh
    home = Path(args.home).resolve()
    if home.exists():
        shutil.rmtree(home)
    env = sandbox_env(home)
    cfg = config_dir(home)
    cfg.mkdir(parents=True, exist_ok=True)

    version = subprocess.run([fresh, "--version"], capture_output=True, text=True, env=env).stdout.strip()
    print(f"Using {version} ({fresh})")

    packages = [p for p in discover() if p.type in KIND_DIRS]
    if args.only:
        packages = [p for p in packages if p.name in args.only or p.rel in args.only]

    request_path = home / "request.json"
    report_path = home / "report.json"
    request = {
        "timeout_ms": args.timeout * 1000,
        "packages": [
            {
                "source": str(p.dir),
                "dir": str(cfg / KIND_DIRS[p.type] / "packages" / package_dir_name(p.name)),
            }
            for p in packages
        ],
    }
    request_path.write_text(json.dumps(request, indent=2))
    shutil.copy(CI_DIR / "install-driver.ts", cfg / "init.ts")

    workdir = home / "workspace"
    workdir.mkdir(exist_ok=True)

    # Pass 1: install every package into a running editor (hot load).
    group(f"Installing {len(packages)} package(s) through Fresh's package manager")
    install_report = run_daemon(fresh, env, workdir, request_path, report_path,
                                deadline=60 + args.timeout * len(packages))
    endgroup()

    # Pass 2: start a new editor on the same config, which loads the installed
    # packages from disk the way a user's next launch does.
    restart_request = home / "restart-request.json"
    restart_request.write_text(json.dumps({"timeout_ms": 0, "packages": []}))
    group("Restarting the editor to load the installed packages from disk")
    restart_report = run_daemon(fresh, env, workdir, restart_request, home / "restart-report.json",
                                deadline=90)
    endgroup()

    log_lines = read_server_logs(home)
    if install_report is None or restart_report is None:
        fail("install", "the editor never wrote its report (driver did not run or timed out)")
        print_log_tail(log_lines)
        return finish()
    for r in (install_report, restart_report):
        if r.get("error"):
            fail("install", f"driver error: {r['error']}")
    report = {**restart_report, "installs": install_report.get("installs", []),
              "hot_plugins": install_report.get("plugins", [])}

    # Grammars: `fresh --cmd grammar list` builds the registry from the config
    # dir exactly as startup does and names the package each grammar came from.
    grammar_list = subprocess.run([fresh, "--cmd", "grammar", "list"], cwd=workdir, env=env,
                                  capture_output=True, text=True)
    report["grammar_list"] = parse_grammar_list(grammar_list.stdout)

    print(f"Plugin API version: {report.get('api_version')}")
    check_report(packages, request, report, log_lines)
    return finish()


def run_daemon(fresh: str, env: dict, workdir: Path, request: Path, report: Path, deadline: float):
    """Start a headless daemon running install-driver.ts; return its report."""
    env = dict(env, FRESH_CI_REQUEST=str(request), FRESH_CI_REPORT=str(report))
    session = "fresh-plugins-ci"
    # `daemon new` starts the server, then tries to attach a client to the
    # terminal; with no TTY (CI) that attach fails, but the server keeps
    # running, so its exit status is not meaningful here.
    started = subprocess.run(
        [fresh, "--cmd", "daemon", "new", session],
        cwd=workdir, env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL,
    )
    print("\n".join((started.stdout + started.stderr).strip().splitlines()[:2]))
    end = time.time() + deadline
    while time.time() < end and not report.exists():
        time.sleep(1)
    subprocess.run([fresh, "--cmd", "daemon", "kill", session], cwd=workdir, env=env, capture_output=True)
    # Wait for the server to exit so the next pass gets a clean start.
    for _ in range(20):
        listed = subprocess.run([fresh, "--cmd", "daemon", "list"], cwd=workdir, env=env,
                                capture_output=True, text=True)
        if session not in listed.stdout:
            break
        time.sleep(0.5)
    if not report.exists():
        return None
    return json.loads(report.read_text())


GRAMMAR_SOURCE = re.compile(r"\s(?:language-pack|bundle|plugin|user)[^()\n]*\(([^)]+)\)\s+(.*)$")


def parse_grammar_list(text: str) -> list[dict]:
    """Rows of `fresh --cmd grammar list` that come from a package."""
    rows = []
    for line in text.splitlines():
        m = GRAMMAR_SOURCE.search(line)
        if m:
            exts = [e.strip().lstrip(".") for e in m.group(2).split(",") if e.strip()]
            rows.append({"package": m.group(1), "extensions": exts, "line": line.strip()})
    return rows


def package_dir_name(name: str) -> str:
    # Mirrors pkg.ts packageDirName for the plain names used in this repo.
    return re.sub(r"[/\\]", "_", name).lstrip(".")


def read_server_logs(home: Path) -> list[str]:
    lines: list[str] = []
    for log in sorted((home / "state").rglob("fresh-server-*.log")):
        lines += log.read_text(encoding="utf-8", errors="replace").splitlines()
    return lines


def print_log_tail(lines: list[str], n: int = 80) -> None:
    group("Fresh server log (tail)")
    for line in lines[-n:]:
        print(line)
    endgroup()


def check_report(packages: list[Package], request: dict, report: dict, log_lines: list[str]) -> None:
    installs = {i["dir"]: i for i in report.get("installs", [])}
    def paths(plugins):
        return {str(Path(p["path"]).resolve()) for p in plugins if p.get("enabled", True)}

    loaded_paths = paths(report.get("plugins", []))
    hot_paths = paths(report.get("hot_plugins", []))
    grammar_exts: dict[str, set[str]] = {}
    for g in report.get("grammar_list", []):
        grammar_exts.setdefault(g["package"], set()).update(g["extensions"])

    rows = ["| Package | Type | Installed | Loaded | Notes |", "|---|---|---|---|---|"]
    group("Install results")
    for pkg, req in zip(packages, request["packages"]):
        installed_dir = Path(req["dir"])
        notes: list[str] = []
        status = installs.get(req["dir"], {})
        installed = bool(status.get("installed"))
        loaded = installed

        if not installed:
            notes.append("not installed")
        else:
            for entry in pkg.plugin_entries():
                rel_entry = entry.relative_to(pkg.dir)
                target = installed_dir / rel_entry
                if not target.exists():
                    target = target.with_suffix(".js")
                if str(target.resolve()) not in hot_paths:
                    loaded = False
                    notes.append(f"plugin {rel_entry} did not load after install")
                if str(target.resolve()) not in loaded_paths:
                    loaded = False
                    notes.append(f"plugin {rel_entry} did not load on restart")
            for grammar in pkg.grammars():
                mine = grammar_exts.get(pkg.name, set())
                missing = [e for e in grammar.get("extensions", []) if e not in mine]
                if missing:
                    loaded = False
                    notes.append(f"`fresh --cmd grammar list` has no {pkg.name} grammar for "
                                 f".{', .'.join(missing)}")

        # Lines the editor logged about this package (load errors, the pkg
        # plugin's "Install failed: ..." status).
        pkg_log = [
            l for l in log_lines
            if ("ERROR" in l or "Install failed" in l or "Failed to" in l)
            and (str(installed_dir) in l or str(pkg.dir) in l)
        ]
        if not installed or not loaded:
            fail(pkg.manifest_path, f"install check failed: {'; '.join(notes)}")
            for l in pkg_log[:10]:
                print(f"       {l}")
        else:
            for l in pkg_log[:5]:
                warn(pkg.manifest_path, f"editor logged: {l[-300:]}")
            ok(f"{pkg.rel}: installed{', loaded' if pkg.plugin_entries() or pkg.grammars() else ''}")

        rows.append(
            f"| `{pkg.name}` | {pkg.type} | {'✅' if installed else '❌'} | "
            f"{'✅' if loaded else '❌'} | {'; '.join(notes)} |"
        )
    endgroup()
    summary(f"### Install test (plugin API v{report.get('api_version')})\n\n" + "\n".join(rows))
    if failures:
        print_log_tail(log_lines)


# --------------------------------------------------------------------------- #
# api-check
# --------------------------------------------------------------------------- #


def cmd_api_check(args: argparse.Namespace) -> int:
    fresh = shutil.which(args.fresh) or args.fresh
    home = Path(args.home).resolve()
    env = sandbox_env(home)
    if not (config_dir(home) / "types" / "fresh.d.ts").exists():
        fail("api-check", "no API declarations in the sandbox; run `ci.py install` first")
        return finish()

    group("fresh --cmd script check")
    for pkg in discover():
        for entry in pkg.plugin_entries():
            if not entry.is_file():
                continue
            result = subprocess.run(
                [fresh, "--cmd", "script", "check", str(entry)],
                env=env, capture_output=True, text=True,
            )
            out = (result.stdout + result.stderr).strip()
            if result.returncode != 0:
                # Keep the message, drop Rust backtraces and the search hints.
                msg = out.split("\n\nStack backtrace:")[0]
                lines = [l.strip() for l in msg.splitlines() if l.strip() and not l.strip().startswith("search:")]
                fail(entry, "; ".join(lines))
            else:
                ok(_rel(entry))
    endgroup()
    return finish()


# --------------------------------------------------------------------------- #
# typecheck
# --------------------------------------------------------------------------- #

TSC_LINE = re.compile(r"^(?P<file>[^(]+)\((?P<line>\d+),(?P<col>\d+)\): error (?P<code>TS\d+): (?P<msg>.*)$")


def cmd_typecheck(args: argparse.Namespace) -> int:
    home = Path(args.home).resolve()
    types = config_dir(home) / "types"
    decls = [str(types / "fresh.d.ts")]
    if (types / "plugins.d.ts").exists():
        decls.append(str(types / "plugins.d.ts"))
    if not Path(decls[0]).exists():
        fail("typecheck", "no API declarations in the sandbox; run `ci.py install` first")
        return finish()

    tsc = shutil.which(args.tsc) or args.tsc
    group("tsc against the installed Fresh's fresh.d.ts")
    for pkg in discover():
        for entry in pkg.plugin_entries():
            if not entry.is_file() or entry.suffix != ".ts":
                continue
            # --noResolve: ignore the plugin's own `/// <reference path=lib/fresh.d.ts>`
            # copy, so the check is against the released API, not a vendored one.
            result = subprocess.run(
                [tsc, "--noEmit", "--pretty", "false", "--target", "es2022", "--lib", "es2022",
                 "--skipLibCheck", "--noResolve", *decls, str(entry.relative_to(ROOT))],
                cwd=ROOT, capture_output=True, text=True,
            )
            errors = 0
            for line in result.stdout.splitlines():
                m = TSC_LINE.match(line)
                if m:
                    errors += 1
                    fail(m["file"], f"{m['code']}: {m['msg']}", line=int(m["line"]))
            if result.returncode != 0 and errors == 0:
                print((result.stdout + result.stderr).strip())
                fail(entry, f"tsc exited with status {result.returncode}")
            elif errors == 0:
                ok(_rel(entry))
    endgroup()
    return finish()


# --------------------------------------------------------------------------- #


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("static")
    p.add_argument("--schemas", required=True, help="directory with package.schema.json and theme.schema.json")
    p.set_defaults(func=cmd_static)

    for name, func in (("install", cmd_install), ("api-check", cmd_api_check), ("typecheck", cmd_typecheck)):
        p = sub.add_parser(name)
        p.add_argument("--fresh", default="fresh", help="path to the fresh binary")
        p.add_argument("--home", default=str(ROOT / ".ci-sandbox"), help="throwaway HOME for the editor")
        p.set_defaults(func=func)
        if name == "install":
            p.add_argument("--timeout", type=int, default=30, help="seconds to wait for each install")
            p.add_argument("--only", nargs="*", help="package names or paths to install (default: all)")
        if name == "typecheck":
            p.add_argument("--tsc", default="tsc")

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
