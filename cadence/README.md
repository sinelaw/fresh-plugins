# Cadence

Hear the rhythm of your prose.

> "This sentence has five words. Here are five more words. Five-word sentences
> are fine. But several together become monotonous." — Gary Provost

Cadence colours every sentence by its length, writes a small **score** under
each paragraph — a sparkline of its sentence lengths plus the word counts — and
flags **drones**: runs of three or more sentences that all have about the same
length. The **Rhythm Sheet** draws the whole piece as one bar per sentence, so
you can see where it gallops and where it plods.

![Sentences coloured by length, with a score under each paragraph](screenshots/rhythm.png)

It only measures. Cadence never suggests, rewrites or generates a word — what
you do with the music is up to you. Everything runs locally and offline.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#cadence
   ```

## Commands

| Command | What it does |
|---|---|
| `Cadence: Toggle Sentence Rhythm` | Turn colours + paragraph scores on/off for the current buffer |
| `Cadence: Cycle View` | Colours + scores → scores only → colours only |
| `Cadence: Rhythm Sheet` | Open a side panel with one bar per sentence, stats and drones. `Enter` jumps to the sentence, `q` closes |
| `Cadence: Next Drone` | Jump to the next monotonous run (wraps around) |

Bind any of them in your keybindings if you use them often.

![The Rhythm Sheet beside the manuscript](screenshots/rhythm-sheet.png)

## Settings

| Setting | Default | |
|---|---|---|
| `auto_enable` | `false` | Turn Cadence on automatically for prose files (`.md`, `.markdown`, `.txt`, `.fountain`, `.org`, `.rst`, `.adoc`) |

Set it under *Settings → Plugin Settings → cadence*, or in `config.json`:

```json
{ "plugins": { "cadence": { "settings": { "auto_enable": true } } } }
```

## Length buckets

| Colour | Name | Words |
|---|---|---|
| gold | staccato | 1–4 |
| green | short | 5–9 |
| blue | medium | 10–17 |
| violet | long | 18–29 |
| coral | sweeping | 30+ |

The sparkline rises one step per five words, on the same scale in every
paragraph. A run is a **drone** when three or more consecutive sentences in a
paragraph differ in length by no more than a quarter of the longest one
(minimum one word): `6·7·6` drones, `4·1·1` does not.

## What counts as prose

Paragraphs are separated by blank lines. Markdown headings, fenced code, front
matter, tables, rules, HTML and images are skipped; list items and block quotes
count, each list item on its own. Common abbreviations (`Dr.`, `Mrs.`, `e.g.`,
single initials) don't end a sentence. Updates live as you type; in files over
64 KB only the paragraphs around the screen are decorated, and unchanged
paragraphs are not re-measured, so a whole novel in one file stays responsive.
Files over 1 MB are skipped.

The tints sit on the xterm-256 colour cube so they keep their hue on terminals
without truecolor, and text on them is drawn light so it stays readable on
light themes too.
