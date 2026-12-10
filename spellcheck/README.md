# Spell Check

Underlines misspelled words as you type and suggests corrections, using
`hunspell` or `aspell`.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#spellcheck
   ```

## Requirements

`hunspell` or `aspell`, with a dictionary for your language, installed on your system
(for example `sudo apt install hunspell hunspell-en-us`).

## Usage

Commands in the command palette:

- **Spell Check: Toggle** turns checking on or off.
- **Spell Check: Correct Word** shows suggestions for the word at the cursor.
- **Spell Check: Next Error** jumps to the next misspelled word.
- **Spell Check: Add to Dictionary** adds the word at the cursor to your personal dictionary.
- **Spell Check: Check Buffer** checks the whole file.
- **Spell Check: Language** switches the dictionary language.
