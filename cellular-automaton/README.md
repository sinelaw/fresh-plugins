# Cellular Automaton

Make the code on your screen come alive. Run a command and every split on
screen turns into a toy at once, each in its own pane, keeping its syntax
colours:

| Command | What happens |
|---|---|
| `Cellular Automaton: Make It Rain` | Every character crumbles and falls like sand, sliding off the letters below it into a heap at the bottom of the pane |
| `Cellular Automaton: Game of Life` | Each non-blank character is a cell in Conway's Game of Life. Newborn cells borrow a parent's glyph and colour. Stops by itself when the board dies out or settles into a loop |
| `Cellular Automaton: Let It Snow` | Snow drifts down in the wind and piles up on top of your code, line by line, until the pane is buried |
| `Cellular Automaton: Stop` | Puts your buffers back |

Press `q`, `Esc`, `Enter` or `Space` to get every pane back at any time.

**Your files are never touched.** The plugin copies what each pane shows into
a throwaway, read-only view in that pane and animates the copy. Stopping puts
the original buffers back with their cursors and scroll positions intact, and
focus back where it was. Nothing is written to disk, and undo history is not
affected.

This is a port of [cellular-automaton.nvim](https://github.com/Eandrju/cellular-automaton.nvim),
the Neovim plugin with "make it rain" and "game of life", plus a seasonal
**Let It Snow** mode.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#cellular-automaton
   ```

## Notes

Run the commands from the command palette. There are no default keybindings;
use the keybinding editor if you want an instant "I'm done for the day" key.

- The animation covers every split on screen, each sized to its pane when the
  command ran. A split hidden behind a maximized one is left alone, and so is
  a pane too small to animate; if the pane you were in is one of those, focus
  moves to an animated pane so the stop keys work. Run it again after resizing
  to fill a new size.
- Double-width characters (CJK, emoji) are left out of the animation, so
  columns stay aligned.
- Make It Rain stops when everything has landed; Let It Snow stops when the
  pane is full of snow. Both leave the final picture on screen until you press
  a key.
- Let It Snow uses Nerd Font snowflakes when **Nerd Font icons** is on in
  Settings (`editor.nerd_font_icons`), and plain Unicode flakes otherwise.
- The animation starts from exactly what the editor drew (Fresh's
  `editor.getRenderedRows()`, Fresh 0.5.12 or newer): wrapped lines, the
  gutter with its fold and diagnostic markers, horizontal scrolling and your
  theme's colours all match, so nothing moves when the animation starts.
