# Code Break

Play Breakout with your own code. Run **Code Break: Play** and the code on
screen becomes a brick wall. Every visible character is a brick in its own
syntax colour, and your line numbers stay in the gutter beside it. Bounce the
ball off your paddle and knock the source out of the pane letter by letter.

![A game of Code Break in progress](screenshots/playing.png)

This is a port of [vim-game-code-break](https://github.com/johngrib/vim-game-code-break),
the much-loved Vim game, with a few extras:

- **Falling letters.** Every brick you break tumbles down the pane. Catch it
  on the paddle for a bonus.
- **Combos.** Each brick the ball breaks before it touches the paddle again
  is worth more than the last.
- **Line clears.** Knock out the last character of a line of code and you
  get a line bonus, and a pop-up names the line you cleared.
- **Multi-ball.** While a ball is in play, `Space` serves another (up to 3),
  as in the original.
- **A best score** that is kept between sessions.

**Your file is never touched.** The game copies what is visible into a
throwaway, read-only view in the same pane. Quitting puts your original
buffer back with its cursor and scroll position intact. Nothing is written to
disk, and undo history is not affected.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#code-break
   ```

## Play

Open a file, scroll to some code you are happy to see destroyed, press
`Ctrl+P` and run **Code Break: Play**.

| Key | Action |
|---|---|
| `←` `→` (or `h` `l`, `a` `d`) | Move the paddle |
| `Space` or `↑` | Launch the ball. With a ball already in play, serve another one (multi-ball, up to 3) |
| `p` | Pause / resume |
| `r` | Start again with the full wall |
| `g` | God mode: the paddle covers the whole floor. Good for watching your code get demolished; scores made with it are not counted as a best |
| `q` or `Esc` | Quit and get your code back |

Score: 10 points per brick, times the current combo (capped at ×25), 100 for
each line of code you clear, 5 for each falling letter you catch. You have 3
balls.

You can also run **Code Break: Quit** from the command palette.

## Notes

- The wall is the top two thirds of the pane you were in, sized to its
  viewport when you start. The bottom third is open field. Make the pane
  bigger before you start for a bigger game.
- Tabs are expanded to 4 columns. Double-width characters (CJK, emoji) are
  left out of the wall, so columns stay aligned.
- The game needs a pane of at least 24×10 cells.
- When only a few bricks are left, the ball leans toward the nearest one so
  the endgame doesn't drag on. In god mode every bounce aims at a brick.

![The end-of-game card](screenshots/game-over.png)
