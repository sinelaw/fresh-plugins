# Linker Script language pack

GNU linker script highlighting for `.ld` and `.lds` files.
Supports commands, symbols, the location counter, integer literals, and block comments.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#languages/linker-script
   ```

Use **Set Language → Linker Script** for scripts with other filenames.
This package provides highlighting. It does not run the linker.

## Validation

Run `./validate.sh` with Python 3, `jsonschema`, and `PyYAML` installed.
Set `FRESH_PACKAGE_SCHEMA` to a local schema file to validate offline.
Open `examples/memory.ld` in Fresh to check highlighting.

## Attribution

The grammar is adapted from [jbw3/SublimeTextLinkerSyntax](https://github.com/jbw3/SublimeTextLinkerSyntax)
at commit `041d15667eca429afd4ff3df3b8f8617a66fc410` (MIT).
Changes add `.lds` detection and common GNU ld commands.
The upstream copyright and license are in [grammars/LICENSE](grammars/LICENSE).
Package code is MIT licensed. See [LICENSE](LICENSE).

Related: [Fresh #3268](https://github.com/sinelaw/fresh/issues/3268).
