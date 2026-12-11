# Aquarium

An asciiquarium that lives in the margins of your text.

Fish swim through the empty space to the right of your lines and slip
*behind* your words wherever a line runs long. Seaweed sways along the bottom
of the window, a jellyfish drifts up through the page, and every so often a
shark cruises past. Typing sends bubbles up from the line you are on; saving
sprinkles food from the top of the window and the fish race for it.

![Fish swimming beside a poem](screenshots/aquarium.png)

Nothing is written to your file. Every creature is inline virtual text hung
off the end of a line, so the buffer, undo history and cursor movement are
exactly what they would be without it. Everything runs locally and offline.

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#aquarium
   ```

## Commands

| Command | What it does |
|---|---|
| `Aquarium: Toggle` | Fill the current buffer's margins with water (run again to drain) |
| `Aquarium: Feed the Fish` | Drop a pinch of food; nearby fish turn and chase it |
| `Aquarium: Add a Fish` | Release one more fish |
| `Aquarium: Release the Shark` | Send a shark across the tank right now |

Bind any of them in your keybindings if you use them often. The tank pauses
while you are in another buffer and resumes when you come back.

![Fish racing for food after a save](screenshots/feeding.png)

## Settings

| Setting | Default | |
|---|---|---|
| `feed_on_save` | `true` | Drop food into the tank every time you save |
| `bubbles_on_typing` | `true` | Send a bubble up from the line you are typing on |

Set them under *Settings → Plugin Settings → aquarium*, or in `config.json`:

```json
{ "plugins": { "aquarium": { "settings": { "feed_on_save": false } } } }
```

## Notes

- Fish only swim where there is open water: to the right of a line's text,
  inside the window. A line that wraps is solid rock.
- The line your cursor sits at the end of is kept clear, so the cursor is
  never pushed out past a fish.
- Inspired by Kirk Baucom's [asciiquarium](https://github.com/cmatsuoka/asciiquarium).
