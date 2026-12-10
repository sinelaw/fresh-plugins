# Decode Lens

See what the opaque values in your logs, configs and fixtures actually mean,
without leaving the editor. Decode Lens draws a short, dimmed note right after
each value it recognizes. The note is virtual text, so the file never changes.

```
"created_at": 1765386220,        ▸ 2025-12-10 17:03:40 UTC · 1y ago
"token": "eyJhbGciOiJIUzI1NiIs…" ▸ JWT HS256 · sub alice · expired 3d ago
"trace": "0193b2f4-6c1e-7a3b-…"  ▸ UUIDv7 · 2024-12-07 09:12:44 UTC · 2y ago
"msg": "SGVsbG8sIFdvcmxkIQ=="    ▸ "Hello, World!"
```

## Install

1. In Fresh, press `Ctrl+P` and run **Package: Install from URL**.
2. Paste this URL and press `Enter`:

   ```
   https://github.com/sinelaw/fresh-plugins#decode-lens
   ```

## What it decodes

| Token | Example | Lens |
|-------|---------|------|
| Unix time, seconds (10 digits) or milliseconds (13 digits), years 2000–2100 | `1765386220` | UTC date and time, plus how long ago or until |
| JWT | `eyJhbGci….eyJzdWIi….sig` | algorithm, subject, and expiry, shown in red once expired |
| UUID v1 / v6 / v7 | `0193b2f4-6c1e-7a3b-…` | the time the ID was created |
| ULID | `01JEXK0T5P…` | the time the ID was created |
| Base64 / base64url that decodes to readable text | `SGVsbG8sIFdvcmxkIQ==` | the decoded text |
| Percent-encoding | `caf%C3%A9%20au%20lait` | `"café au lait"` |
| `\uXXXX` / `\u{…}` escapes | `été` | `"été"` |

Random IDs (UUID v4), hex strings, plain words and numbers outside the
2000–2100 range get no note, which keeps the noise down.

## Commands

| Command | What it does |
|---------|--------------|
| `Decode Lens: Toggle` | Show or hide all lenses. Lenses are on by default. |
| `Decode Lens: Inspect at Cursor` | Opens a side panel with the full decoding: a JWT's header and payload pretty-printed with every time claim (`exp`, `iat`, `nbf`…) converted, a timestamp in UTC, ISO 8601 and relative form, the whole decoded base64 text (pretty-printed when it's JSON). Press `q` or `Esc` to close it. |
| `Decode Lens: Copy Decoded Value` | Copies the decoded form of the token under the cursor: an ISO 8601 date for timestamps and IDs, `{header, payload}` JSON for a JWT, or the decoded text. |
| `Decode Lens: Refresh` | Recomputes every lens, which updates relative times such as "3h ago". |

Put the cursor anywhere inside the token, or right after it, before you run
the cursor commands. No keys are bound by default. To add one, use
**Keybindings** in the settings.

## Notes

- Decode Lens never verifies JWT signatures. It only decodes them.
- Relative times are computed when a line is drawn. Run **Refresh** to update
  them in a buffer you've kept open for a long time.
- Lines longer than 20,000 characters are skipped, and each line gets at most
  8 lenses.
