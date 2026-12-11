# Sketchpad

Draw boxes, lines and arrows in plain text, by hand. Turn Sketchpad on and the
cursor becomes a pen: the arrow keys draw with Unicode box-drawing characters,
and corners, tees and crossings join up on their own (`─` meets `│` and becomes
`┼`). It's [Monodraw](https://monodraw.helftone.com/), [asciiflow](https://asciiflow.com/)
and [venn.nvim](https://github.com/jbyuki/venn.nvim) inside Fresh — for
diagrams in READMEs and design docs, maps in your notes, zines, comics and
plain-text art.

```
╭──────────╮      ┏━━━━━━━━━━━┓      ╔═════════╗
│  drafts  │─────▶┃  revise   ┃─────▶║  print  ║
╰────┬─────╯      ┗━━━━━┳━━━━━┛      ╚═════════╝
     │                  ▲
     └──────────────────┘
```

Nothing is generated. Every stroke is yours, and the result is ordinary text
that any editor, terminal or `git diff` shows the same way.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#sketchpad
   ```

## Use

Run **Sketchpad: Toggle Drawing** from the command palette (`Ctrl+P`). The pen
starts where your cursor is and is shown as an orange cell; the status bar shows
the brush, the tool and the pen position, and a key legend is drawn under the
last line of the page (it is not part of the text).

![Drawing a plot web in a markdown notes file](screenshots/diagram.png)

![Typing a label anywhere on the page](screenshots/label.png)

| Key | What it does |
|---|---|
| `←` `↑` `↓` `→` | Draw a line one cell in that direction. Turning makes a corner; crossing a line makes a junction |
| `Shift`+arrows | Move the pen without drawing |
| `Space` | Lift / lower the pen (lifted, the arrows just move) |
| `b` | Next brush: light `┌─┐`, rounded `╭─╮`, heavy `┏━┓`, double `╔═╗`, ascii `+-+` |
| `r` … `r` | Mark one corner, move, press `r` again: a rectangle between the two (`Esc` cancels) |
| `a` | Arrowhead at the pen, pointing the way you last moved (`▶ ◀ ▲ ▼`, or `> < ^ v` in ascii) |
| `t` / `Enter` | Type a label: keys overwrite the page from the pen. `Enter` goes to the next line under where you started, `Backspace` rubs out, arrows move, `Esc` returns to drawing |
| `e` | Eraser on/off: the arrows rub out instead of drawing |
| `x` / `Delete` | Erase the cell under the pen |
| `u` / `Ctrl+Z` | Undo the last stroke (each stroke, box or label key is one undo step) |
| `?` | Hide / show the key legend drawn under the page |
| `q` / `Esc` | Put the pen down and go back to normal editing |

Saving, the command palette, splits and everything else keep working while you
draw.

## How it works

- The page is the buffer. The pen can wander past the end of a line or below the
  last line; empty space there is shown with faint dots and only becomes real
  text when you draw on it. Lines you draw on have their trailing spaces trimmed,
  so a drawing leaves no whitespace litter behind.
- Each cell's line glyph is read back as the set of directions it connects to
  (north, east, south, west), across all brushes. A stroke adds a direction to
  the cell it leaves and the opposite one to the cell it enters, and the cell is
  redrawn with the glyph for the combined set in the current brush. A straight
  run (`─`, `│`) or an ASCII `+` only counts the sides whose neighbour reaches
  back, so turning at the end of a line makes a corner (`┐`), not a tee (`┬`).
- Every stroke is a single `replaceRange` edit, so undo walks back one stroke at
  a time and other plugins see an ordinary edit. Keys are applied strictly in
  order, so holding an arrow key down draws a clean line.
- When you leave, any blank lines the pen added below the end of the file are
  given back.

## Limits

- Columns are counted in characters. Tabs and double-width characters (CJK,
  most emoji) on a line you draw over will shift what comes after them; use
  spaces in drawings.
- Very long lines scroll horizontally as usual, but the pen doesn't scroll the
  view by itself when it wanders past the right edge in empty space.
