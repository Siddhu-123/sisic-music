# UI theme consistency audit (read-only)

Scope: `web-app/src` (React/Vite). No source files were edited. Counts come from `grep` over `*.css` and `*.jsx`. Line numbers were re-checked for the cited rules. Items marked **verify** are inferred from selector names or partial reads and need a rendered check.

Tooling note: the shell `grep` is aliased to ugrep, which errors on some patterns. `/usr/bin/grep` was used instead.

## Summary: top 10 problems (ranked by visible impact)

1. **Modal and panel widths disagree for the same component.** Equalizer is 480px at `App.css:4340` and 680px at `responsive-ui.css:1274`. Queue is 340px at `App.css:1167` and 420px at `responsive-ui.css:844`. Song info is 760px at `App.css:1524`. Song review is 620px at `App.css:3479`. Recommendations is 520px at `App.css:4770`. Delete playlist is 440px at `App.css:6379`. Taste profile is about 1140px at `App.css:4857`. There is no size scale.
2. **Light and dark themes use different visual languages.** Light is neumorphic: `--shadow-raised`, `--shadow-soft` and `--shadow-inset` at `App.css:2266-2270`. Dark is sky-blue glow at `App.css:2299-2303`. Radius jumps from 8px (`App.css:21`) to 18px in both themes (`App.css:2271`, `2304`). Every component is therefore styled twice, and the two sets drift.
3. **Colour literals bypass the tokens.** There are 507 hex literals across CSS and JSX: `App.css` 312, `player-reference.css` 28, `responsive-ui.css` 23, `song-tiles.css` 19, `TasteProfileModal.jsx` 13, `ThemeToggle.jsx` 2, and 1 each in `ConstellationView.jsx`, `main.jsx` and `App.jsx`. Examples: `#a53e49` (`App.css:1594`, `3866`), status colours `#f2c94c`, `#79a7ff`, `#ff8f8f` (`App.css:303-307`), and `#232323` (`App.css:3132`).
4. **`!important` overrides everywhere.** 47 in `App.css`, 5 in `responsive-ui.css`, 4 in `song-tiles.css`, 1 in `player-reference.css`. Example: `App.css:1164` forces `.icon-btn--active` colour. Use of `!important` hides which rule wins and makes theme changes fragile.
5. **Icon and close buttons have three sizes.** `.icon-btn` is 38px at `App.css:2739`, but `responsive-ui.css:138` makes it 44px on mobile. `.neumorphic-button--icon` is 36px at `App.css:5572`. `.taste-close-btn` is 36px at `App.css:4966`. The same class is declared twice in `App.css` (`461` and `2739`).
6. **Theme colour meta does not match the active theme.** `index.html:9` sets `#e7e8ec` (light). `App.jsx:320` sets `#12141a` for dark. The actual dark background is `#070a13` (`App.css:2288`). The browser chrome colour is therefore off in dark mode.
7. **Font weight 900 is used but Inter is only loaded to 800.** `index.html:14` loads Inter 400-800. `App.css:4262` sets `font-weight: 900`, which falls back to a synthetic bold or the system face. The Inter stack is also declared in three places: `App.css:27`, `App.css:2339`, `responsive-ui.css:24`. Offline, the Google Fonts request fails and the UI silently switches to system sans (see Fonts).
8. **Radius scale has no steps.** Tokens are 8px (`App.css:21`) and 18px (`App.css:2271`). Hard-coded radii appear as 14px (`player-reference.css:205`), 20px (`responsive-ui.css:790`), and 24px on `.modal-content` (`App.css:5504`). Pills and cards therefore look unrelated.
9. **Spacing and sizing are raw px.** 2,653 px literals across CSS and JSX. The root `--rem` is 12px (`App.css:3124`) and is changed by media queries (`App.css:3301-3313`), so px and rem spacing scale differently.
10. **Duplicate selectors with competing values.** `.queue-panel` at `App.css:1167` and `2921`, `.panel-header h2` at `App.css:906` and `2835`, `.icon-btn` at `App.css:461` and `2739`, `.panel-action-btn` at `App.css:949` and `2849`, plus `responsive-ui.css:220` and `456`. Whichever loads last wins (load order at `App.jsx:54-56`). Player height is also split: `--player-h` is 90px at `App.css:20` and 92px at `responsive-ui.css:12`.

## Design tokens found

| Token | Value | Where |
|---|---|---|
| `--green` (accent) | `#1db954` base | `App.css:2-21` |
| `--green` (light) | `#4d58c8` | `App.css:2248` |
| `--green` (dark) | `#38bdf8` | `App.css:2276` |
| `--bg` (light) | `#e7e8ec` | `App.css:2256` |
| `--bg` (dark) | `#070a13` | `App.css:2288` |
| `--player-h` | 90px base, 92px override | `App.css:20`, `responsive-ui.css:12` |
| `--sidebar-w` | 340px | `responsive-ui.css:11` |
| `--radius` | 8px base, 18px light/dark | `App.css:21`, `2271`, `2304`, `2332` |
| `--shadow-light/dark/raised/soft/inset` | neumorphic (light), glow (dark) | `App.css:2266-2270`, `2299-2303`, duplicate at `2327-2331` |
| `--rem` | 12px base, media overrides | `App.css:3124`, `3301-3313` |
| Player text/panel vars | `--player-ink`, `--player-panel` | `player-reference.css:238-244` |

Duplicate token blocks: light and dark are declared under `[data-theme]` and again under `prefers-color-scheme` (`App.css:2308`, `2327-2332`). Behaviour differs when the user toggles theme versus relying on the OS setting.

Missing tokens (no variable exists, values are literals): status colours, danger red, shadow glow, modal sizes, icon-button size, type scale, spacing scale.

## Hard-coded values

Counts are from `grep -rEo` over `*.css` and `*.jsx` (hex 507, px 2,653).

Worst file:line examples:

| Kind | Worst location | Note |
|---|---|---|
| Hex colours | `App.css` (312 total) | Status: `App.css:303-307`. Danger: `App.css:1594`, `3866`. Dark-mode text: `App.css:3132` (`#232323`). |
| Hex in `player-reference.css` | 28 | Parallel to `App.css` tokens, not using them. Lines 238-244 define player vars. |
| Hex in `responsive-ui.css` | 23 | Overrides rather than tokens. |
| Hex in `song-tiles.css` | 19 | `song-tiles.css:42`: `background:#fff` on `.tile-face`, which ignores dark theme. |
| Hex in `TasteProfileModal.jsx` | 13 | Inline SVG fills at `TasteProfileModal.jsx:179-191`, `219-247`, `388-391`. |
| Hex in `ThemeToggle.jsx` | 2 | `ThemeToggle.jsx:51`, `78` (`#D9D9D9`). Not verified in this pass. |
| Font stack | 3 declarations | `App.css:27`, `App.css:2339`, `responsive-ui.css:24`. |
| Mono stack | 1 | `App.css:5349`. |
| `!important` | 57 total | `App.css` 47, `responsive-ui.css` 5, `song-tiles.css` 4, `player-reference.css` 1. |
| Inline styles in JSX | many | `App.jsx:2261` inline button style. `App.jsx:2333-2337` storage panel uses `.modal-backdrop`. `App.jsx:2387-2394` playlist picker. Full JSX inline-style count not measured (verify). |

## Per-component table (modals, panels, windows)

Size S / M / L proposal is in the last section. "Current" lists every declaration found, in cascade order.

| Component | Class | Current width / max-width | Radius | Close button | Title class | File:line |
|---|---|---|---|---|---|---|
| Equalizer | `.equalizer-modal` | 480px (base), 680px (responsive) | inherited | `.icon-btn` | `.modal-title` | `App.css:4340`, `responsive-ui.css:1274` |
| Recommendations | `.recommendations-modal` | 520px | inherited | `.icon-btn` | `.modal-title` | `App.css:4770`, `JSX RecommendationsModal.jsx:48-68` |
| Taste profile | `.taste-profile-modal` | about 1140px; media blocks | inherited | `.taste-close-btn` 36px | `.taste-modal-title` | `App.css:4857`, `4923`, `4966`; `responsive-ui.css:1019`, `1110`, `1149` |
| Delete playlist | `.delete-playlist-modal` | 440px (`min(92vw, 440px)`) | inherited | `.neumorphic-button--icon` 36px | `.modal-title` | `App.css:6379`, `DeletePlaylistModal.jsx:20-47` |
| Song info panel | `.song-info-panel` | `min(760px, 100%)` base; responsive override | not measured (verify) | `.icon-btn` | `.panel-header h2` | `App.css:1524`, `1545`; `responsive-ui.css:444`; `SongInfoPanel.jsx:34-44` |
| Song review panel | `.song-review-panel` | `min(620px, 100%)` | inherited | `.icon-btn` | `.panel-header h2` | `App.css:3479`; `SongReviewPanel.jsx:92-99` |
| Queue panel | `.queue-panel` | 340px (`App.css:1167`, `2921`); 420px (`responsive-ui.css:844`) | inherited | `.icon-btn` | `.panel-header h2` | `App.css:1167`, `1417`, `2921`, `3084`; `responsive-ui.css:844`; `QueuePanel.jsx:152` |
| Playback settings | `.playback-settings__panel` | `min(300px, 100vw - 32px)`, radius 20px | 20px | none | none | `responsive-ui.css:790-800` |
| Storage panel | `.storage-panel` | not measured | not measured | not measured | not measured | `App.css:886`, `1096`; `App.jsx:2333-2337` (verify) |
| Gemma service | `.gemma-service-panel` | not measured | not measured | not measured | not measured | `App.css:963` (verify) |
| Login / setup card | `.setup-card` | not measured | not measured | n/a | n/a | `App.css:1312`, colour override `1411` (`#f4f6fb`) |
| Generic modal shell | `.modal-content` | not set (max-width set by subclass) | 24px | `.modal-title-row` | `.modal-title` | `App.css:5504`, `5518`, `5528`; backdrops at `App.css:874`, `1091`, `2818`, `6461`; overlays at `5492`, `6465` |
| Playlist picker | inline | not measured | not measured | not measured | not measured | `App.jsx:2387-2394` (verify) |

Close-button families:

| Class | Size | Declared at |
|---|---|---|
| `.icon-btn` | 38px (desktop), 44px (mobile) | `App.css:461`, `2739`; `responsive-ui.css:129-138` |
| `.neumorphic-button--icon` | 36px | `App.css:5572`; `responsive-ui.css:130` |
| `.taste-close-btn` | 36px | `App.css:4966`, `4981` |
| `.panel-action-btn` | not measured | `App.css:949`, `961`, `2849`, `2858`; `responsive-ui.css:220`, `456` |

Title families: `.panel-header h2` (`App.css:906`, `2835`), `.modal-title` (`App.css:5528`), `.taste-modal-title` (`App.css:4923`). Font sizes and weights differ across these; not measured per property (verify).

## Duplicates and conflicts

| Selector | Locations | Conflict |
|---|---|---|
| `.queue-panel` | `App.css:1167`, `2921`, `responsive-ui.css:844` | Width 340px vs 420px. Winner depends on load order. |
| `.icon-btn` | `App.css:461`, `2739`, `responsive-ui.css:129-138` | 38px vs 44px vs `!important` in `App.css:1164`. |
| `.panel-header h2` | `App.css:906`, `2835` | Two declarations; check which sizes win. |
| `.panel-action-btn` | `App.css:949`, `2849`, `responsive-ui.css:220`, `456`, `783` | Four blocks. |
| `--green` | `App.css:2`, `2248`, `2276` | Accent changes per theme; some components hard-code `#1db954` or `#38bdf8` instead. |
| `--radius` | `App.css:21`, `2271`, `2304`, `2332` | 8px vs 18px. |
| `body` font | `App.css:27`, `2339`, `responsive-ui.css:24` | Three declarations. |
| Theme block | `App.css:2245-2305` and `2308`, `2327-2332` | `[data-theme]` and `prefers-color-scheme` blocks duplicate the same tokens. |
| `--player-h` | `App.css:20`, `responsive-ui.css:12` | 90px vs 92px. |
| Taste profile media | `responsive-ui.css:1019`, `1110`, `1149` | Three breakpoints, none aligned with the modal tokens. |
| Modal backdrop | `App.css:874`, `1091`, `2818`, `6461`, `responsive-ui.css:436` | Five backdrops, slightly different blur or opacity (verify values). |
| Modal overlay | `App.css:5492`, `6465`, `responsive-ui.css:712` | Three. |

Dead or unreferenced CSS candidates (verify with a JSX grep before deleting, since classes may be built dynamically):

- `.playlist-card` at `App.css:160`, `802`
- `.playlist-grid` at `App.css:796`
- `.song-card__art` at `App.css:268`
- `.song-card__title` at `App.css:281`
- `.song-status` at `App.css:284`, variants `303-307`

## Fonts

- Loaded: Inter 400, 500, 600, 700, 800 from Google Fonts (`index.html:12-14`). `preconnect` to `fonts.googleapis.com` and `fonts.gstatic.com` (`index.html:12-13`).
- CSP allows the font host: `style-src` includes `https://fonts.googleapis.com` and `font-src` includes `https://fonts.gstatic.com` (`index.html:17`).
- Used at weight 900: `App.css:4262`. Not loaded, so the browser synthesises or falls back.
- Fallback stacks: `App.css:27` (`'Inter', -apple-system, ...`), `App.css:2339` (`Inter, ui-sans-serif, ...`), `responsive-ui.css:24`. Each differs slightly in its fallback order.
- Hard-coded third font: `song-tiles.css:42` sets `font-family: Inter, system-ui, sans-serif` on `.tile-face`. Redundant but harmless.
- Monospace: `App.css:5349` (`ui-monospace, SFMono-Regular, Menlo, ...`). Used for numeric readouts (verify usage).
- Offline risk: the app is a PWA and should work offline, but the Google Fonts request is not cached by the service worker unless configured (verify `vite.config` / SW). Offline, the UI uses system sans, so layout shifts.

## Proposed single token set

Colours (light and dark both defined once, theme switches values only):

```
--color-accent: #4d58c8 (light) / #38bdf8 (dark)
--color-accent-contrast: #ffffff / #070a13
--color-bg: #e7e8ec (light) / #070a13 (dark)
--color-surface: (new, one per theme)
--color-text: (existing --text)
--color-text-muted: (existing --text-muted)
--color-border: (existing --border)
--color-danger: #a53e49 (both)
--color-warning: #f2c94c (both)
--color-info: #79a7ff (both)
--color-error: #ff8f8f (both)
--color-tile-bg: var(--color-surface) (replaces #fff in song-tiles.css:42)
--color-theme-meta: #e7e8ec (light) / #070a13 (dark)   (fixes App.jsx:320 and index.html:9)
```

Type scale (rem, base 12px per `App.css:3124`; use one scale and remove the media-query overrides at `App.css:3301-3313`):

```
--font-family-ui: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif
--font-family-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
--font-size-xs: .72rem
--font-size-sm: .78rem
--font-size-md: .85rem
--font-size-lg: 1rem
--font-size-xl: 1.25rem
--font-weight-regular: 400
--font-weight-medium: 500
--font-weight-semibold: 600
--font-weight-bold: 700
--font-weight-extrabold: 800   (remove use of 900 at App.css:4262)
```

Spacing (4px grid):

```
--space-1: 4px
--space-2: 8px
--space-3: 12px
--space-4: 16px
--space-5: 20px
--space-6: 24px
```

Radius (replace `--radius` 8px/18px split, and the 14/20/24px literals):

```
--radius-sm: 8px
--radius-md: 14px
--radius-lg: 20px
--radius-pill: 999px
```

Shadow (one name per role; light keeps neumorphic, dark keeps glow, same names):

```
--shadow-raised, --shadow-soft, --shadow-inset   (existing, keep names; define once per theme)
```

Control sizes:

```
--control-sm: 36px   (icon buttons in modals: .neumorphic-button--icon, .taste-close-btn)
--control-md: 38px   (desktop .icon-btn)
--control-touch: 44px (touch targets, responsive-ui.css:138)
```

Modal sizes (S / M / L):

| Size | Width | Used by |
|---|---|---|
| S | `min(440px, 92vw)` | Delete playlist (`App.css:6379`), playback settings (`responsive-ui.css:790`) |
| M | `min(620px, 94vw)` | Equalizer (currently 480 / 680), recommendations (520), song review (620) |
| L | `min(960px, 96vw)` | Taste profile (currently about 1140), song info (760) |

Queue panel stays a drawer at `min(420px, 100vw)` (`responsive-ui.css:844`), and the 340px desktop rules (`App.css:1167`, `2921`) are removed.

## Notes for the next step

- Keep this report as the source of truth. No edits were made.
- Before any change, verify the **verify** items above with a rendered check (playwright on the shared test window, per the user's browser rule). Tests passing does not prove UI looks right.
- Tool friction (to report to the user): shell `grep` is aliased to ugrep, which errors on some patterns. Use `/usr/bin/grep`.
